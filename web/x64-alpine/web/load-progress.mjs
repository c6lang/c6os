/*
 * load-progress.mjs — honest loading progress for the x64-alpine page.
 *
 * One module, two sides of the same measurement:
 *
 *   - the guest Worker (worker.js) streams every asset (`fetch` +
 *     res.body.getReader()), inflates the gzip-delivered ones and reports
 *     `{loaded, total, measured, ms, rate}` samples to the page;
 *   - the page (page.js) renders those samples once per animation frame into
 *     the #boot-loader overlay, and mirrors them into `window.__C6OS_load`
 *     (`{ phase, assets: [{url, loaded, total, done, ms}], error }`).
 *
 * Nothing here may touch the DOM at import time: the Worker imports this
 * module too (it has no `document`).  The UI class only touches the DOM when
 * it is constructed with a real root element.
 *
 * Measurement rules (documented in docs/x64lang-page-load-progress.md):
 *
 *   - `Content-Length` present and the received byte count never exceeds it
 *     -> determinate: percent + "MB / MB" + average MB/s;
 *   - header missing, or the received bytes exceed it (a gzip transfer the
 *     browser transparently inflates, a chunked response, a service worker
 *     that re-framed the body) -> indeterminate: a growing MB counter and the
 *     rate, never a fabricated percent;
 *   - gzip assets inflated in-page (the uya-agent module) report the inflated
 *     byte count read from the `DecompressionStream`, with the gzip ISIZE
 *     trailer as the expected total (only used when it is plausible).
 */

/* Phases shown to the user, in order.  `kind: 'download'` phases have a byte
 * counter; `kind: 'spinner'` phases (wasm compile / instantiate) have no
 * observable progress, so they show the phase name and elapsed ms only. */
export const LOAD_PHASES = [
	{ id: 'prepare', label: '准备 (net bridge)', kind: 'spinner' },
	/* The default image (and any page-supplied firmware): one `/2` container
	 * that also carries the guest, so it is downloaded/parsed before the kernel
	 * row.  It is a real transfer (or a real 0-byte page hand-over), measured by
	 * the Worker, never a placeholder that advances on a timer. */
	{ id: 'firmware', label: '镜像 (rootfs)', kind: 'download' },
	{ id: 'kernel', label: '内核 (c6os.wasm)', kind: 'download' },
	{ id: 'kernel-compile', label: '编译内核', kind: 'spinner' },
	{ id: 'guest', label: '客户机 (busybox wasm)', kind: 'download' },
	{ id: 'guest-compile', label: '编译客户机', kind: 'spinner' },
	{ id: 'image', label: '镜像 (manifest/blob)', kind: 'download' },
	{ id: 'instantiate', label: '实例化', kind: 'spinner' },
	{ id: 'shell', label: '启动 shell', kind: 'spinner' },
];

export const PHASE_IDS = LOAD_PHASES.map((phase) => phase.id);

/* The assets the page can show a byte counter for.  The page pre-creates a
 * row per id so a message about any of them always has somewhere to land.
 *
 * This list is the boot plan the user reads, so it holds ONLY the assets a
 * boot of this page actually requests.  It used to also pre-create `agent`,
 * `agent-inflate`, `manifest` and `image`, which the /2 container route never
 * touches (the container carries the guest and the agent module, and its
 * manifest arrives inside it), so every published boot showed four rows that
 * sat on "等待" forever and read as a stalled download.  A boot that really
 * does use one of those (`?guest=`/uploaded firmware, a /1 pair page) still
 * gets its row: `LoadProgressUi.asset()` creates an entry for an unknown id on
 * the first sample. */
export const LOAD_ASSETS = [
	{ id: 'kernel', label: '内核 (c6os.wasm)', phase: 'kernel' },
	{ id: 'guest', label: '客户机 (busybox wasm)', phase: 'guest' },
	/* The default image: the rootfs container named by `rootfs-version.json`.
	 * It is the only image row a published boot fills, and the one that carries
	 * the guest module.  On a version match this row is an OPFS hit (0 bytes
	 * transferred, `cached`), not a download. */
	{ id: 'firmware', label: '镜像 (rootfs 容器)', phase: 'firmware' },
	/* The version manifest itself: a few hundred bytes, fetched once per boot,
	 * and the ONLY rootfs request a warm boot makes. */
	{ id: 'rootfs', label: '版本清单 (rootfs-version.json)', phase: 'firmware' },
];

const MIB = 1024 * 1024;

export function now() {
	return typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now();
}

/* Human labels.  MB here is MiB (1024^2); the exact byte counts are in
 * window.__C6OS_load / the HUD, so nothing is rounded away from a machine. */
export function formatBytes(bytes) {
	const n = Number(bytes) || 0;
	if (n < 1024) return n + ' B';
	if (n < MIB) return (n / 1024).toFixed(1) + ' KB';
	if (n < 1024 * MIB) return (n / MIB).toFixed(1) + ' MB';
	return (n / (1024 * MIB)).toFixed(2) + ' GB';
}

export function formatRate(bytesPerSecond) {
	const rate = Number(bytesPerSecond) || 0;
	if (!(rate > 0)) return '';
	if (rate < 1024) return rate.toFixed(0) + ' B/s';
	if (rate < MIB) return (rate / 1024).toFixed(0) + ' KB/s';
	return (rate / MIB).toFixed(1) + ' MB/s';
}

export function formatMs(ms) {
	const n = Number(ms);
	if (!Number.isFinite(n) || n < 0) return '';
	if (n < 1000) return Math.round(n) + ' ms';
	return (n / 1000).toFixed(2) + ' s';
}

/* The one line of text a loader row shows, from the entry it holds.  Pure (no
 * DOM) so the wording -- especially the "this load did no work" wording of an
 * OPFS cache hit -- is testable without a browser.
 *
 * A cache hit must NOT read like a download: the row used to say
 * `164.97 MB 已接收 · 完成` for bytes that never crossed the network, and the
 * row above it was titled `解压 uya-agent (inflate)` on a load that inflated
 * nothing.  Both said the wrong thing about the one saving the cache exists
 * for, which is why "still inflating" was the user's report. */
export function formatAssetRow(entry) {
	if (!entry) return '';
	const determinate = entry.measured === true && entry.total > 0;
	const pct = determinate ? Math.min(100, (entry.loaded / entry.total) * 100) : 0;
	let text;
	if (!entry.loaded && !entry.done) {
		text = '等待';
	} else if (entry.cached === true) {
		/* An OPFS hit: nothing was downloaded and nothing was inflated.  Say
		 * what did happen, and what it saved. */
		text = entry.loaded
			? '来自 OPFS 缓存 · 恢复 ' + formatBytes(entry.loaded)
			: '来自 OPFS 缓存 · 无需下载';
		if (entry.done && entry.ms) text += ' · 还原 ' + formatMs(entry.ms);
		if (entry.savedMs > 0) text += ' · 省去解压 ' + formatMs(entry.savedMs);
		return text;
	} else if (entry.carried === true) {
		/* The bytes arrived inside the image container: they crossed the
		 * network once, as the container, so this row must not claim its own
		 * transfer ("… 已接收" would double-count the guest in the byte
		 * totals).  Say where they came from and how big the module is. */
		text = entry.loaded
			? '镜像内自带 · 无需单独下载 (' + formatBytes(entry.loaded) + ')'
			: '镜像内自带 · 无需单独下载';
		if (entry.done && entry.ms) text += ' · ' + formatMs(entry.ms);
		return text;
	} else if (determinate) {
		text = formatBytes(entry.loaded) + ' / ' + formatBytes(entry.total) +
			' · ' + Math.floor(pct) + '%';
		const rate = formatRate(entry.rate);
		if (rate && !entry.done) text += ' · ' + rate;
	} else {
		text = formatBytes(entry.loaded) + ' 已接收';
		const rate = formatRate(entry.rate);
		if (rate && !entry.done) text += ' · ' + rate;
		if (entry.done) text += ' · 完成';
	}
	if (entry.done && entry.ms) text += ' · ' + formatMs(entry.ms);
	return text;
}

/* Coalesce high-frequency samples into at most one call per `minMs`: the
 * first sample goes through immediately, later ones are folded into a trailing
 * call so the last (largest) counter is never lost.  Used on both sides: the
 * Worker throttles what it posts, the page throttles what it paints. */
export function createThrottle(fn, minMs = 80) {
	let last = 0;
	let timer = 0;
	let pending = null;
	let hasPending = false;
	const fire = (value) => {
		last = now();
		if (typeof fn === 'function') fn(value);
	};
	const trailing = () => {
		timer = 0;
		if (!hasPending) return;
		const value = pending;
		pending = null;
		hasPending = false;
		fire(value);
	};
	const throttled = (value) => {
		const t = now();
		if (!last || t - last >= minMs) {
			fire(value);
			return;
		}
		pending = value;
		hasPending = true;
		if (!timer) timer = setTimeout(trailing, Math.max(1, minMs - (t - last)));
	};
	/* Final sample: deliver a supplied value immediately and drop anything
	 * still queued, so a done sample can never be followed by a stale
	 * `done:false` one (that would leave the row looking unfinished). */
	throttled.flush = (value) => {
		if (timer) { clearTimeout(timer); timer = 0; }
		pending = null;
		hasPending = false;
		if (value !== undefined) fire(value);
	};
	return throttled;
}

export function isGzipStream(bytes) {
	return !!bytes && bytes.byteLength > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/* gzip ISIZE: the uncompressed size modulo 2^32, stored little-endian in the
 * last four bytes.  Good enough for browser assets (all < 4 GiB); 0 when the
 * trailer is missing/unreadable. */
export function gzipIsize(bytes) {
	if (!bytes || bytes.byteLength < 18) return 0;
	const n = bytes.byteLength;
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const value = (view[n - 4] | (view[n - 3] << 8) | (view[n - 2] << 16) |
		(view[n - 1] * 0x1000000)) >>> 0;
	return value;
}

function describe(err) {
	if (!err) return 'unknown error';
	const name = err.name ? err.name + ': ' : '';
	return name + String(err.message || err);
}

/* A failed asset fetch.  `status` is the HTTP status (0 for a network error)
 * and `received` is how many body bytes arrived before the failure. */
export class AssetError extends Error {
	constructor(url, status, message, received = 0) {
		super(message);
		this.name = 'AssetError';
		this.url = url;
		this.status = status;
		this.received = received;
	}
}

/* Stream one URL and report byte progress.  Returns
 *   { bytes, total, measured, ms, status, samples, etag, lastModified }
 * where `total` is the size actually transferred (the declared Content-Length
 * when it matched, the received byte count otherwise).
 *
 * `etag` / `lastModified` are the HTTP validators of THIS response, verbatim
 * ('' when the host sent none).  They are returned because they are the only
 * proof a later load has that the asset is unchanged: the OPFS wasm-asset cache
 * records them with the stored bytes and re-validates with a HEAD, so a caller
 * that stores an asset without its validators can never be proved fresh again
 * (see worker.js `loadAgentAsset`, which is exactly where that bug lived --
 * every reload compared the host's ETag against a row that recorded '').
 *
 * `headers` makes the request CONDITIONAL (`If-None-Match` /
 * `If-Modified-Since`, the kernel cache in web/rootfs-cache.mjs).  A 304 is
 * not an error and
 * has no body, so it resolves to `{ notModified: true, bytes: null, ... }`
 * instead of throwing: "the copy you already hold is still current" is the
 * cheapest possible hit, and the caller boots its cached bytes. */
export async function streamFetchBytes(url, options = {}) {
	const {
		onProgress = null,
		signal = null,
		minIntervalMs = 80,
		headers = null,
	} = options;
	const startedAt = now();
	const init = { cache: 'no-store', signal: signal || undefined };
	if (headers && typeof headers === 'object') init.headers = headers;
	let response;
	try {
		response = await fetch(url, init);
	} catch (err) {
		throw new AssetError(url, 0, 'network error: ' + describe(err));
	}
	/* Captured before the body is read: these are the response's identity,
	 * and the caller needs them to re-validate a cached copy later. */
	const etag = response.headers.get('etag') || '';
	const lastModified = response.headers.get('last-modified') || '';
	if (response.status === 304) {
		return {
			bytes: null,
			total: 0,
			measured: false,
			declared: 0,
			ms: Math.max(0.001, now() - startedAt),
			rate: 0,
			status: 304,
			etag,
			lastModified,
			samples: 0,
			notModified: true,
		};
	}
	if (!response.ok) {
		/* Drain/cancel so a rejected response cannot keep a connection open. */
		try {
			if (response.body && typeof response.body.cancel === 'function') {
				await response.body.cancel();
			}
		} catch { /* ignore */ }
		throw new AssetError(url, response.status,
			'HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : ''));
	}

	const header = response.headers.get('content-length');
	const declared = header && /^\d+$/.test(String(header).trim())
		? Number(String(header).trim())
		: 0;
	let loaded = 0;
	let samples = 0;
	const chunks = [];
	const notify = createThrottle((sample) => {
		samples += 1;
		if (typeof onProgress === 'function') onProgress(sample);
	}, minIntervalMs);

	const emit = (done, extra) => {
		const elapsedMs = Math.max(0.001, now() - startedAt);
		const measured = declared > 0 && loaded <= declared;
		notify(Object.assign({
			url,
			loaded,
			total: measured ? declared : loaded,
			measured,
			rate: loaded / (elapsedMs / 1000),
			ms: elapsedMs,
			done,
		}, extra || {}));
	};

	if (response.body && typeof response.body.getReader === 'function') {
		const reader = response.body.getReader();
		for (;;) {
			let chunk;
			try {
				chunk = await reader.read();
			} catch (err) {
				throw new AssetError(url, response.status,
					'body stream failed after ' + loaded + ' B: ' + describe(err), loaded);
			}
			if (!chunk || chunk.done) break;
			const value = chunk.value;
			if (!value || !value.byteLength) continue;
			chunks.push(value);
			loaded += value.byteLength;
			emit(false);
		}
	} else {
		/* No streaming body (an opaque/old response): one honest lump. */
		const buffer = new Uint8Array(await response.arrayBuffer());
		chunks.push(buffer);
		loaded += buffer.byteLength;
	}

	const bytes = new Uint8Array(loaded);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const elapsedMs = Math.max(0.001, now() - startedAt);
	const measured = declared > 0 && loaded === declared;
	const finalSample = {
		url,
		loaded,
		total: measured ? declared : loaded,
		measured,
		rate: loaded / (elapsedMs / 1000),
		ms: elapsedMs,
		done: true,
	};
	/* Delivered through the throttle's flush so a queued intermediate sample
	 * cannot land after this one. */
	if (typeof onProgress === 'function') notify.flush(finalSample);
	else notify.flush();
	return {
		bytes,
		total: measured ? declared : loaded,
		measured,
		declared,
		ms: elapsedMs,
		rate: loaded / (elapsedMs / 1000),
		status: response.status,
		/* Response identity, for re-validating a cached copy (see above). */
		etag,
		lastModified,
		samples,
	};
}

/* Inflate a gzip buffer, reporting the number of *inflated* bytes written so a
 * 15.7 MB transfer that expands to 172.9 MB is still measured honestly. */
export async function inflateGzipBytes(gzBytes, options = {}) {
	const { onProgress = null, minIntervalMs = 80 } = options;
	if (!isGzipStream(gzBytes)) throw new Error('gzip magic 1f 8b missing');
	if (typeof DecompressionStream !== 'function') {
		throw new Error('DecompressionStream is unavailable in this context');
	}
	const isize = gzipIsize(gzBytes);
	const startedAt = now();
	let reader;
	try {
		reader = new Blob([gzBytes]).stream()
			.pipeThrough(new DecompressionStream('gzip'))
			.getReader();
	} catch (err) {
		throw new Error('gzip inflate failed (' + gzBytes.byteLength + ' B): ' + describe(err));
	}
	const chunks = [];
	let loaded = 0;
	/* ISIZE is only an upper bound we trust while it stays ahead of the
	 * counter; if the stream is longer than the trailer claims we drop the
	 * percent rather than run past 100%. */
	const notify = createThrottle((sample) => {
		if (typeof onProgress === 'function') onProgress(sample);
	}, minIntervalMs);
	for (;;) {
		let chunk;
		try {
			chunk = await reader.read();
		} catch (err) {
			throw new Error('gzip inflate failed after ' + loaded + ' B: ' + describe(err));
		}
		if (!chunk || chunk.done) break;
		const value = chunk.value;
		if (!value || !value.byteLength) continue;
		chunks.push(value);
		loaded += value.byteLength;
		const measured = isize > 0 && loaded <= isize;
		notify({
			loaded,
			total: measured ? isize : loaded,
			measured,
			ms: now() - startedAt,
			rate: loaded / (Math.max(0.001, now() - startedAt) / 1000),
			done: false,
		});
	}
	const bytes = new Uint8Array(loaded);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const elapsedMs = Math.max(0.001, now() - startedAt);
	/* Same rule as streamFetchBytes: the done sample is flushed, so a queued
	 * intermediate (done:false) sample cannot overwrite it. */
	if (typeof onProgress === 'function') {
		notify.flush({
			loaded,
			total: loaded,
			measured: isize === loaded,
			ms: elapsedMs,
			rate: loaded / (elapsedMs / 1000),
			done: true,
		});
	} else {
		notify.flush();
	}
	return {
		bytes,
		total: loaded,
		declared: isize,
		measured: isize === loaded,
		ms: elapsedMs,
		rate: loaded / (elapsedMs / 1000),
	};
}

/* ------------------------------------------------------------------------- *
 * Page-side overlay.
 * ------------------------------------------------------------------------- */

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const ICON = { pending: '·', active: '▸', done: '✓', failed: '✗' };

/*
 * The overlay is a two-column report:
 *
 *   ✓ 内核 (c6os.wasm) 412 ms
 *   ▸ 客户机 (busybox wasm)
 *     客戶机 ………… [========      ]  6.2 / 10.6 MB · 58% · 9.1 MB/s
 *
 * `state` (what the tests read) is a plain object mirrored into
 * `window.__C6OS_load` once per animation frame.
 */
export class LoadProgressUi {
	constructor(options = {}) {
		const {
			root = null,
			assets = LOAD_ASSETS,
			phases = LOAD_PHASES,
			onRetry = null,
			minDisplayMs = 0,
		} = options;
		this.root = root;
		this.startedAt = now();
		this.minDisplayMs = Math.max(0, Number(minDisplayMs) || 0);
		this.onRetry = typeof onRetry === 'function' ? onRetry : null;
		this.phaseId = 'prepare';
		this.finished = false;
		this.error = null;
		/* Last overlay notice (the loading-screen ^C carries one, see
		 * decideInterrupt at the end of this module).  Empty by default. */
		this.noticeText = '';
		this.phases = phases.map((phase) => ({
			id: phase.id, label: phase.label, kind: phase.kind,
			state: 'pending', ms: null,
		}));
		this.assets = new Map();
		this.order = [];
		for (const asset of assets) {
			this._assetEntry(asset.id, asset.label);
		}
		this.visible = !!root;
		this._raf = 0;
		this._fallbackTimer = 0;
		this._tick = 0;
		this._dirty = true;
		if (root) this._build();
		else this._publish();
		this._startClock();
	}

	/* ---- public state --------------------------------------------------- */
	_assetEntry(id, label, url) {
		let entry = this.assets.get(id);
		if (!entry) {
			entry = {
				id, label: label || id, url: url || '',
				loaded: 0, total: 0, measured: false, done: false, ms: 0,
				rate: 0, status: 0,
				/* An OPFS-cache hit: the bytes came from disk, so there is no
				 * transfer to show and `savedMs` is the decompression that did
				 * not happen (worker.js reports both).  Both default to "no
				 * cache involved" so a row that was never cached renders
				 * exactly as before. */
				cached: false, savedMs: 0,
			};
			this.assets.set(id, entry);
			this.order.push(id);
		} else {
			if (label) entry.label = label;
			if (url) entry.url = url;
		}
		return entry;
	}

	/* Upsert one asset sample.  A sample may omit anything it did not
	 * measure; the previous value is kept, so a `total` can never go back to
	 * a fabricated number after the Content-Length turned out to be wrong. */
	asset(sample = {}) {
		const id = String(sample.id || '');
		if (!id) return;
		const entry = this._assetEntry(id, sample.label, sample.url);
		if (typeof sample.url === 'string' && sample.url) entry.url = sample.url;
		if (Number.isFinite(sample.loaded)) entry.loaded = Math.max(0, sample.loaded);
		if (Number.isFinite(sample.total)) entry.total = Math.max(0, sample.total);
		if (typeof sample.measured === 'boolean') entry.measured = sample.measured;
		if (Number.isFinite(sample.ms)) entry.ms = sample.ms;
		if (Number.isFinite(sample.rate)) entry.rate = sample.rate;
		if (Number.isFinite(sample.status)) entry.status = sample.status;
		/* Cache provenance is sticky for one boot: once a sample says "this
		 * came from disk", a later sample about the same row may not turn it
		 * back into a network transfer. */
		if (sample.cached === true) entry.cached = true;
		if (Number.isFinite(sample.savedMs) && sample.savedMs > 0) entry.savedMs = sample.savedMs;
		if (sample.done === true) {
			entry.done = true;
			if (!entry.measured) entry.total = entry.loaded;
		} else if (sample.done === false && !entry.done) {
			/* Monotonic: a stale in-flight sample that arrives after the done
			 * one must not flip the row back to "in progress". */
			entry.done = false;
		}
		/* A fresh byte sample means the retry worked: clear the error box. */
		if (this.error && this.error.id === id) this.clearError();
		this._schedule();
	}

	/* The root attribute is an exact trace of the phase, so it is written on
	 * every transition (about ten writes per boot) *and* on each frame flush.
	 * Short phases (a 1-2 ms compile) share a frame with their neighbour, and
	 * a frame-throttled attribute would silently skip them. */
	_markRootPhase() {
		if (typeof document !== 'undefined' && document.documentElement) {
			document.documentElement.dataset.phase = this.phaseId;
		}
	}

	/* Phase transitions.  `begin(id)` marks every earlier phase done (so the
	 * list cannot show a later phase as active while an earlier one is still
	 * pending, even if a message is lost). */
	begin(phaseId) {
		const index = this.phases.findIndex((phase) => phase.id === phaseId);
		if (index < 0) return;
		for (let i = 0; i < index; i += 1) {
			const phase = this.phases[i];
			if (phase.state === 'pending') { phase.state = 'done'; if (phase.ms === null) phase.ms = 0; }
		}
		const current = this.phases[index];
		if (current.state !== 'done') current.state = 'active';
		this.phaseId = phaseId;
		this._markRootPhase();
		this._schedule();
	}

	finishPhase(phaseId, ms) {
		const phase = this.phases.find((item) => item.id === phaseId);
		if (!phase) return;
		phase.state = 'done';
		phase.ms = Number.isFinite(ms) ? ms : null;
		this._schedule();
	}

	/* A failed asset: the URL, the status/message and (when the page wired
	 * one) a retry button that re-runs only this fetch. */
	fail(detail = {}) {
		this.error = {
			phase: detail.phase || this.phaseId,
			id: detail.id || '',
			label: detail.label || '',
			url: detail.url || '',
			status: Number(detail.status) || 0,
			message: String(detail.message || 'asset fetch failed'),
			retryable: detail.retryable !== false,
		};
		this.phaseId = 'error';
		this._showError();
		this._schedule();
	}

	clearError() {
		const resume = this.error && this.error.phase ? this.error.phase : 'prepare';
		this.error = null;
		if (this._errorBox) this._errorBox.hidden = true;
		if (this._retryBtn) {
			this._retryBtn.disabled = false;
			this._retryBtn.textContent = '重试';
		}
		if (this.phaseId === 'error') {
			this.phaseId = resume;
			this._markRootPhase();
		}
		this._schedule();
	}

	retryStarted() {
		if (!this._retryBtn) return;
		this._retryBtn.disabled = true;
		this._retryBtn.textContent = '重试中…';
	}

	/* Boot is done: hide the overlay.  There is deliberately no artificial
	 * minimum display time (see the doc): a warm load is still long enough
	 * that the overlay never flashes, and a forced minimum would delay the
	 * first prompt for no benefit. */
	finish() {
		if (this.finished) return;
		this.finished = true;
		this._finishedAt = Math.max(0, now() - this.startedAt);
		for (const phase of this.phases) {
			if (phase.state !== 'done') { phase.state = 'done'; if (phase.ms === null) phase.ms = 0; }
		}
		this.phaseId = 'ready';
		this._markRootPhase();
		this._stopClock();
		this._flush();
		if (this.root) {
			this.root.hidden = true;
			this.root.setAttribute('aria-busy', 'false');
		}
		this.visible = false;
		document.documentElement.dataset.phase = 'ready';
		this._publish();
	}

	/* Page-level fatal error (no isolation, no SAB): get out of the way so
	 * the #err box is what the user sees. */
	dismiss(reason) {
		this._stopClock();
		this.phaseId = 'error';
		this._markRootPhase();
		this.visible = false;
		if (this.root) this.root.hidden = true;
		document.documentElement.dataset.phase = 'error';
		if (reason) this.error = { phase: 'boot', id: '', label: '', url: '', status: 0, message: String(reason), retryable: false };
		this._publish();
	}

	/* ---- DOM ------------------------------------------------------------ */
	_build() {
		const root = this.root;
		root.hidden = false;
		root.setAttribute('aria-busy', 'true');
		this._elapsedEl = root.querySelector('.boot-elapsed') || el('span', 'boot-elapsed', '0.0 s');
		const phaseList = root.querySelector('.boot-phases');
		const assetList = root.querySelector('.boot-assets');
		if (phaseList) phaseList.textContent = '';
		if (assetList) assetList.textContent = '';
		this._phaseRows = new Map();
		this._rows = new Map();
		for (const phase of this.phases) {
			if (!phaseList) break;
			const li = el('li', 'pending');
			li.dataset.phase = phase.id;
			li.append(el('span', 'boot-ico', ICON.pending), el('span', 'boot-phasename', phase.label),
				el('span', 'boot-phasems', ''));
			phaseList.append(li);
			this._phaseRows.set(phase.id, li);
		}
		for (const id of this.order) {
			if (!assetList) break;
			this._addRow(id, assetList);
		}
		/* Error/retry block: built here (not in index.html) so the static
		 * markup stays a small, always-visible skeleton. */
		const box = el('div', 'boot-error');
		box.hidden = true;
		const title = el('div', 'boot-error-title', '资源加载失败');
		const url = el('div', 'boot-error-url');
		const detail = el('div', 'boot-error-detail');
		const retry = el('button', 'boot-retry', '重试');
		retry.type = 'button';
		retry.addEventListener('click', () => {
			if (!this.onRetry || !this.error) return;
			this.retryStarted();
			try { this.onRetry(this.error.id, this.error); } catch { /* page handles */ }
		});
		box.append(title, url, detail, retry);
		const foot = root.querySelector('.boot-foot');
		if (foot && foot.parentNode) foot.parentNode.insertBefore(box, foot);
		else root.querySelector('.boot-box')?.append(box);
		this._errorBox = box;
		this._errorUrl = url;
		this._errorDetail = detail;
		this._retryBtn = retry;
	}

	/* One row per asset.  Rows are created for the known assets up front and on
	 * demand for anything that shows up later (the test-only `probe`), so an
	 * unknown sample is never silently dropped from the overlay. */
	_addRow(id, list = this.root && this.root.querySelector('.boot-assets')) {
		if (!list || this._rows.has(id)) return null;
		const entry = this.assets.get(id) || this._assetEntry(id, id);
		const li = el('li', 'pending');
		li.dataset.id = id;
		const bar = el('span', 'boot-bar');
		const fill = el('i');
		bar.append(fill);
		const num = el('span', 'boot-num', '等待');
		li.append(el('span', 'boot-name', entry.label), bar, num);
		list.append(li);
		const row = { li, bar, num, fill };
		this._rows.set(id, row);
		return row;
	}

	_showError() {
		if (!this._errorBox || !this.error) return;
		const err = this.error;
		this._errorBox.hidden = false;
		this._errorUrl.textContent = err.url || '(no URL)';
		const status = err.status ? 'HTTP ' + err.status + ' · ' : '';
		this._errorDetail.textContent = status + err.message +
			(err.id ? ' · 资源: ' + (err.label || err.id) : '');
		const canRetry = err.retryable && !!this.onRetry;
		this._retryBtn.hidden = !canRetry;
		this._retryBtn.disabled = false;
		this._retryBtn.textContent = '重试';
		this.phaseId = 'error';
		this._markRootPhase();
		this._setPhaseRow('error');
	}

	_setPhaseRow() {
		for (const phase of this.phases) {
			const li = this._phaseRows.get(phase.id);
			if (!li) continue;
			const text = phase.state === 'done'
				? (phase.ms ? formatMs(phase.ms) : '')
				: (phase.state === 'active' ? '进行中…' : '');
			li.className = phase.state;
			li.querySelector('.boot-ico').textContent = ICON[phase.state] || ICON.pending;
			li.querySelector('.boot-phasems').textContent = text;
		}
	}

	_startClock() {
		if (this._tick) return;
		this._tick = setInterval(() => {
			if (this.finished) { this._stopClock(); return; }
			this._dirty = true;
			this._flush();
		}, 250);
	}

	_stopClock() {
		if (this._tick) { clearInterval(this._tick); this._tick = 0; }
		if (this._raf) { try { cancelAnimationFrame(this._raf); } catch { /* ignore */ } this._raf = 0; }
		if (this._fallbackTimer) { clearTimeout(this._fallbackTimer); this._fallbackTimer = 0; }
	}

	/* At most one DOM update per animation frame.  A 250 ms timeout backs the
	 * rAF up for hidden/headless renderers so `__C6OS_load` keeps advancing
	 * even when frames are not produced. */
	_schedule() {
		this._dirty = true;
		if (this._raf) return;
		if (typeof requestAnimationFrame === 'function') {
			this._raf = requestAnimationFrame(() => {
				this._raf = 0;
				this._flush();
			});
		}
		if (!this._fallbackTimer) {
			this._fallbackTimer = setTimeout(() => {
				this._fallbackTimer = 0;
				if (this._dirty) this._flush();
			}, 250);
		}
	}

	_flush() {
		if (!this._dirty) return;
		this._dirty = false;
		if (this._fallbackTimer) { clearTimeout(this._fallbackTimer); this._fallbackTimer = 0; }
		const elapsedMs = now() - this.startedAt;
		if (this._elapsedEl) this._elapsedEl.textContent = (elapsedMs / 1000).toFixed(1) + ' s';
		if (this.root) {
			this._setPhaseRow();
			for (const id of this.order) {
				const entry = this.assets.get(id);
				const row = this._rows.get(id) || this._addRow(id);
				if (!row) continue;
				const pct = entry.total > 0 && entry.measured
					? Math.min(100, (entry.loaded / entry.total) * 100) : 0;
				const determinate = entry.measured && entry.total > 0;
				row.li.className = entry.done ? 'done' : (entry.loaded > 0 ? 'active' : 'pending');
				/* The bar is indeterminate unless the declared length held:
				 * a done-but-unmeasurable row shows a full bar (the bytes all
				 * arrived) while its text still says only "已接收". */
				row.bar.className = 'boot-bar ' +
					(entry.done ? 'det done' : (determinate ? 'det' : 'indet'));
				row.fill.style.width = (entry.done || determinate)
					? (entry.done ? '100%' : pct.toFixed(1) + '%')
					: '';
				row.num.textContent = formatAssetRow(entry);
			}
			this.root.dataset.phase = this.phaseId;
		}
		document.documentElement.dataset.phase = this.phaseId;
		this._publish();
	}

	/* Machine-readable mirror, rebuilt every flush (never per chunk). */
	_publish() {
		const elapsedMs = this.finished && Number.isFinite(this._finishedAt)
			? this._finishedAt
			: Math.max(0, now() - this.startedAt);
		const state = {
			phase: this.phaseId,
			phaseLabel: (this.phases.find((phase) => phase.id === this.phaseId) || {}).label || this.phaseId,
			phases: this.phases.map((phase) => ({
				id: phase.id, label: phase.label, state: phase.state,
				ms: phase.ms === null ? null : Math.round(phase.ms),
			})),
			assets: this.order.map((id) => {
				const entry = this.assets.get(id);
				return {
					id: entry.id,
					label: entry.label,
					url: entry.url,
					loaded: entry.loaded,
					total: entry.total,
					measured: entry.measured,
					done: entry.done,
					ms: Math.round(entry.ms || 0),
					rate: Math.round(entry.rate || 0),
					status: entry.status || 0,
					/* "was this row served from the OPFS cache, and how much
					 * decompression did that save" -- machine-readable so a
					 * test can prove a reload did no work, not just read the
					 * sentence. */
					cached: entry.cached === true,
					savedMs: Math.round(entry.savedMs || 0),
					/* The bytes came in with the image container, not as this
					 * row's own download (a /2 container carries the guest). */
					carried: entry.carried === true,
				};
			}),
			error: this.error ? { ...this.error } : null,
			notice: this.noticeText || '',
			visible: this.visible,
			startedAt: Math.round(this.startedAt),
			elapsedMs: Math.round(elapsedMs),
			updatedAt: Math.round(now()),
		};
		if (typeof window !== 'undefined') window.__C6OS_load = state;
		return state;
	}

	/* Test-only: force a flush and return the snapshot (used by
	 * check-load-progress.mjs for the chunked/no-Content-Length case). */
	probe() {
		this._dirty = true;
		this._flush();
		return this._publish();
	}

	/* One honest line under the phase list: what the page did with a keystroke
	 * that could not be delivered yet (see decideInterrupt below).  Only the
	 * newest notice is kept, so pressing ^C ten times on the loading screen
	 * says one thing once.  Never throws: a notice may not stop a boot. */
	notice(text) {
		this.noticeText = String(text || '');
		if (!this.root) return this.noticeText;
		try {
			if (!this._noticeEl) {
				this._noticeEl = el('div', 'boot-notice');
				const foot = this.root.querySelector('.boot-foot');
				const host = foot && foot.parentNode ? foot.parentNode : this.root;
				if (foot && foot.nextSibling) host.insertBefore(this._noticeEl, foot.nextSibling);
				else host.appendChild(this._noticeEl);
			}
			this._noticeEl.textContent = this.noticeText;
			this._noticeEl.hidden = !this.noticeText;
		} catch { /* DOM-less renderer */ }
		return this.noticeText;
	}
}

/* ---- what a `^C` means while the page is still loading --------------------
 *
 * `^C` has to get the user back to a prompt (page.js escalateInterrupt), and
 * the one case where only a restart can honour it is a guest that spins
 * without ever making a syscall: the byte stays in the IN ring because no host
 * code runs.  page.js therefore escalates a still-queued `^C` to a restart
 * after a grace period *and* a frozen worker heartbeat.
 *
 * That reasoning collapses while the page is still loading.  A worker that is
 * fetching, inflating or instantiating has a legitimately frozen heartbeat --
 * it is busy, not spinning -- the guest is not at a prompt, and a byte that
 * was queued then cannot have been read by anyone.  Restarting there throws
 * away exactly the download/decompress work the user is watching (the report:
 * "ctrl+c 就重启了" on the loading screen).  So while loading, a `^C` is
 * *swallowed*: the ring is cleared so the byte cannot turn into a surprise
 * SIGINT for the shell later, one notice says so, and nothing restarts.
 *
 * Why swallow and not "cancel the load": cancelling the boot from a keystroke
 * would be a new, destructive action the user did not ask for -- the loading
 * screen has no cancel affordance, the overlay is not a prompt, and a `^C`
 * meant to stop a command cannot be aimed at a boot that has not started a
 * command yet.  Dropping the byte is the same rule the first boot has always
 * had ("keystrokes are refused until the prompt exists"), now stated out loud
 * and extended to restarts, where the overlay has already been dismissed.
 *
 * The decision is kept here, as one pure function, because load-progress.mjs
 * is the only page module that can be imported under Node (it touches the DOM
 * only when constructed with a real root): check-load-interrupt-node.mjs
 * drives these three cases without a browser.
 */
export const LOAD_INTERRUPT_NOTICE =
	'^C 已忽略：镜像还在加载（下载 / 解压 / 实例化），加载不会被 ^C 中断，客机也不会重启；' +
	'加载完、出现提示符后 ^C 照常送达。';

export const INTERRUPT_ACTION = Object.freeze({
	NONE: 'none',
	SWALLOW: 'swallow',
	RESTART: 'restart',
});

export const INTERRUPT_NOTICE = Object.freeze({
	LOAD_DROPPED: 'load-interrupt-dropped',
	UNDELIVERABLE: 'interrupt-undeliverable',
});

/* probe:
 *   loading         no interactive prompt yet: the loader owns the screen
 *                   (page.js: not pageReady, or the guest has not reached
 *                   'running' + its first prompt byte)
 *   ready           the page can restart the guest at all (pageReady && worker)
 *   interruptQueued an unconsumed 0x03 is still sitting in the IN ring
 *   queued          how many bytes the ring holds (for the honest count)
 *   guestRunning    GUEST_STATE === 1 (the SAB's own truth)
 *   waitedMs        now - max(lastBeatAt, interruptSeenAt): the grace base
 *   graceMs         INTERRUPT_GRACE_MS from the page
 *   noticed         the loading notice was already emitted for this boot
 *
 * Returns { action, reason, clearInput, notice }:
 *   action      'none' | 'swallow' | 'restart'
 *   clearInput  drop everything queued in the IN ring (swallow only)
 *   notice      a stable notice id, or null when nothing new should be said
 */
export function decideInterrupt(probe = {}) {
	const {
		loading = false,
		ready = false,
		interruptQueued = false,
		guestRunning = false,
		waitedMs = 0,
		graceMs = 1000,
		noticed = false,
	} = probe || {};
	if (interruptQueued !== true) {
		return { action: INTERRUPT_ACTION.NONE, reason: 'no-interrupt', clearInput: false, notice: null };
	}
	/* Loading wins over every other rule: a frozen beat here is the loader
	 * working, not a guest refusing to read. */
	if (loading === true) {
		return {
			action: INTERRUPT_ACTION.SWALLOW,
			reason: 'load-no-prompt',
			clearInput: true,
			notice: noticed === true ? null : INTERRUPT_NOTICE.LOAD_DROPPED,
		};
	}
	if (ready !== true) {
		return { action: INTERRUPT_ACTION.NONE, reason: 'not-ready', clearInput: false, notice: null };
	}
	const waited = Number.isFinite(waitedMs) ? Math.max(0, waitedMs) : 0;
	const grace = Number.isFinite(graceMs) ? Math.max(0, graceMs) : 0;
	if (guestRunning === true && waited >= grace) {
		return {
			action: INTERRUPT_ACTION.RESTART,
			reason: INTERRUPT_NOTICE.UNDELIVERABLE,
			clearInput: false,
			notice: INTERRUPT_NOTICE.UNDELIVERABLE,
		};
	}
	return { action: INTERRUPT_ACTION.NONE, reason: 'grace-not-elapsed', clearInput: false, notice: null };
}
/* ------------------------------------------------------------------------- *
 * Boot source: a guest wasm / firmware the user supplies
 *
 * The page boots ONE bundled artifact pair by default, and since the /2
 * container it is a single file: `image/image.c6img.gz` carries the rootfs AND
 * the docker image's own lifted `/bin/busybox`, so neither
 * `build/busybox-sh-uya.wasm` nor the /1 `image/manifest.json` +
 * `image/image.bin` pair is fetched by a default boot any more (the wasm is
 * still published as the fallback for a `/1` container).  D6 lets a user point
 * the same page at their own artifacts -- most importantly at the *dynamic*
 * guest (`docs/x64lang-dynamic-linking.md` §9).
 *
 * Two sources per artifact, plus the bundled default:
 *
 *   1. `?guest=<url>` / `?firmware=<url>` -- a URL parameter, resolved against
 *      `document.baseURI` by the page (the Worker always receives an absolute
 *      URL, exactly like the bundled assets);
 *   2. an upload / drag-drop in the page (guest `.wasm`, firmware `.c6img.gz`),
 *      including a firmware restored from the OPFS image cache;
 *   3. the bundled default: the `/2` container (`PAGE.firmwareUrl`), whose own
 *      module IS the guest unless step 1 or 2 chose another one.
 *
 * The selection and the validation are pure functions here, not in page.js,
 * for the same reason `decideInterrupt` is: load-progress.mjs is the only page
 * module that imports without a DOM, so `tests/check-guest-override-node.mjs`
 * can pin the priority order and every rejection code without a browser.
 * Which *bytes* are booted is then proved by booting the same file the page
 * would fetch through the real adapter (see that test).
 *
 * `?guest=` is fetched and validated by the page itself, then handed to the
 * Worker as a `blob:` URL of the validated bytes: the Worker keeps its single
 * `fetch(guestUrl) -> WebAssembly.compile -> createRuntime({guestWasm})` path,
 * a rejected module never reaches it, and an 11 MB guest crosses the network
 * once instead of twice.  `?firmware=` is inflated and parsed with the same
 * `image-firmware.mjs` the upload box uses, so a `/2` firmware carries its
 * `/lib/c6os/*.c6wasm` modules through the *existing* module store
 * (worker.js -> `createRuntime({modules})` -> `createModuleStore` ->
 * `__x64_host_load_module`); there is no second loader.  The bundled default
 * container takes the same route, except that the Worker downloads it itself
 * (`firmwareUrl`) so the transfer is measured and retryable like every other
 * boot asset, and `firmwareGuestModule()` picks its `/bin/busybox` row as the
 * guest wasm.
 * ------------------------------------------------------------------------- */

/** What `chooseBootSource()` picked.  `kind` is always one of these three. */
export const BOOT_SOURCE_KIND = Object.freeze({
	QUERY: 'query',
	UPLOAD: 'upload',
	DEFAULT: 'default',
});

/* A URL parameter is a cache key + a path, not a document: 2 KiB is far more
 * than any real asset URL and small enough that a garbage value cannot be
 * mistaken for a data: payload. */
const MAX_BOOT_URL_CHARS = 2048;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"
const WASM_VERSION = 1;

function bootError(code, message) {
	return { ok: false, code, message };
}

/**
 * Accept one `?guest=` / `?firmware=` value.
 *
 * Accepted: an `http:`/`https:` URL, a protocol-relative `//host/path` (it
 * inherits the document's scheme, which the page only allows to be http(s)),
 * or any document-relative path.  Rejected with a stable `code`:
 *   EEMPTYURL   nothing was given at all
 *   EBADURL     empty, whitespace/control characters, or over 2 KiB
 *   EBADSCHEME  a scheme that is not http(s) -- `javascript:`, `data:`,
 *               `blob:`, `file:` are refused here rather than handed to fetch
 *
 * The returned `url` is the value verbatim (the page resolves it against
 * `document.baseURI`); nothing is decoded or rewritten.
 */
export function sanitizeBootUrl(value) {
	if (value === null || value === undefined) {
		return bootError('EEMPTYURL', 'the URL parameter has no value');
	}
	let raw;
	try {
		raw = String(value).trim();
	} catch (_) {
		return bootError('EBADURL', 'the URL parameter is not a string');
	}
	if (!raw) return bootError('EBADURL', 'the URL is empty: give a relative path or an http(s) URL');
	if (raw.length > MAX_BOOT_URL_CHARS) {
		return bootError('EBADURL', `the URL is ${raw.length} chars; the limit is ${MAX_BOOT_URL_CHARS}`);
	}
	if (/[\s\u0000-\u001f\u007f]/.test(raw)) {
		return bootError('EBADURL', 'the URL contains whitespace or a control character');
	}
	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
	if (scheme) {
		const name = scheme[1].toLowerCase();
		if (name !== 'http' && name !== 'https') {
			return bootError('EBADSCHEME', `only http(s) or a relative URL is accepted, got '${name}:'`);
		}
	}
	return { ok: true, url: raw };
}

/**
 * Parse the two override parameters out of a query string.
 *
 * @param {string|URLSearchParams} search `location.search` (with or without
 *   the leading `?`) or an already-built URLSearchParams
 * @returns {{guest: object|null, firmware: object|null}} one entry per
 *   parameter that was present: `{ ok:true, url }` or
 *   `{ ok:false, code, message }`.  `null` means "not requested".
 */
export function parseBootQuery(search) {
	let params;
	if (typeof URLSearchParams !== 'undefined' && search instanceof URLSearchParams) {
		params = search;
	} else {
		let text = String(search === null || search === undefined ? '' : search);
		if (text.startsWith('?')) text = text.slice(1);
		try {
			params = new URLSearchParams(text);
		} catch (_) {
			params = new URLSearchParams('');
		}
	}
	const read = (name) => {
		if (!params.has(name)) return null;
		const check = sanitizeBootUrl(params.get(name));
		return check.ok
			? { ok: true, url: check.url, name, code: null, message: null }
			: { ok: false, url: '', name, code: check.code, message: check.message };
	};
	return { guest: read('guest'), firmware: read('firmware') };
}

/**
 * Validate that some bytes really are a wasm module, before anything is
 * booted from them.
 *
 * Two independent gates, because each catches what the other cannot:
 *   - the 8-byte header (magic `\0asm` + version 1) rejects an HTML 404 page,
 *     a PNG, a gzip file or a truncated download immediately, with a message
 *     that names the byte that is wrong;
 *   - `WebAssembly.validate()` rejects a file that has the header but a
 *     corrupt section/type layout.  It is the same validation
 *     `WebAssembly.compile()` would do, so "validated here" means "the Worker
 *     will not fail to compile this", not merely "the header looks right".
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {{ok:true, bytes:number, version:number, validated:boolean}|
 *   {ok:false, code:string, message:string}}
 *   `validated:false` only when the host has no WebAssembly.validate (the
 *   header checks still ran); it is reported instead of implied.
 */
export function validateGuestWasm(bytes) {
	let u8 = null;
	if (bytes instanceof Uint8Array) {
		u8 = bytes;
	} else if (typeof ArrayBuffer !== 'undefined' && bytes instanceof ArrayBuffer) {
		u8 = new Uint8Array(bytes);
	} else if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(bytes)) {
		u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	if (!u8) return bootError('EBADTYPE', 'expected the guest wasm as a Uint8Array, ArrayBuffer or view');
	const n = u8.byteLength;
	if (n === 0) return bootError('EEMPTY', 'the guest wasm is 0 bytes');
	if (n < 8) {
		return bootError('ETOOSHORT',
			`the guest is ${n} B; a wasm module needs at least 8 B (magic + version)`);
	}
	for (let i = 0; i < WASM_MAGIC.length; i += 1) {
		if (u8[i] !== WASM_MAGIC[i]) {
			const got = '0x' + Number(u8[i]).toString(16).padStart(2, '0');
			return bootError('EBADMAGIC',
				`not a wasm module: byte ${i} is ${got}, expected 00 61 73 6d ("\\0asm")`);
		}
	}
	const version = ((u8[4] | (u8[5] << 8) | (u8[6] << 16) | (u8[7] << 24)) >>> 0);
	if (version !== WASM_VERSION) {
		return bootError('EBADVERSION',
			`wasm binary version ${version} is not supported (only ${WASM_VERSION} is)`);
	}
	const canValidate = typeof WebAssembly !== 'undefined' &&
		typeof WebAssembly.validate === 'function';
	if (canValidate) {
		let valid = false;
		try {
			valid = WebAssembly.validate(u8) === true;
		} catch (_) {
			valid = false;
		}
		if (!valid) {
			return bootError('EINVALID',
				'the bytes have the wasm magic and version but WebAssembly.validate() ' +
				'rejected the module (corrupt section or type layout)');
		}
	}
	return { ok: true, bytes: n, version, validated: canValidate };
}

/**
 * Apply the override priority: URL parameter, then upload, then the bundled
 * default.  A *rejected* parameter or upload never blocks the next source; it
 * is reported in `error` so the page can say why the default is what ran.
 *
 * @param {{query?:object|null, upload?:{url:string,label?:string}|null,
 *   fallback?:{url:string,label?:string}|null, what?:string}} input
 *   `query` is one entry from parseBootQuery(); `upload` is the already-read
 *   file (`url` may be a `blob:` URL the page created); `fallback` is the
 *   bundled artifact (`what` only names it in messages).
 * @returns {{kind:string, url:string, label:string, error:object|null}}
 *   `kind` is 'query' | 'upload' | 'default'; `error` is
 *   `{ source, code, message }` for the highest-priority source that was
 *   rejected while a lower one ran, or null.
 */
export function chooseBootSource(input) {
	const options = input || {};
	const { query = null, upload = null, fallback = null, what = 'guest' } = options;
	let rejected = null;
	if (query) {
		if (query.ok === true && query.url) {
			return {
				kind: BOOT_SOURCE_KIND.QUERY,
				url: String(query.url),
				label: String(query.url),
				error: null,
			};
		}
		rejected = {
			source: BOOT_SOURCE_KIND.QUERY,
			code: query.code || 'EBADURL',
			message: query.message || ('the ?' + what + '= value was rejected'),
		};
	}
	if (upload && upload.url) {
		return {
			kind: BOOT_SOURCE_KIND.UPLOAD,
			url: String(upload.url),
			label: String(upload.label || upload.url),
			error: rejected,
		};
	}
	const fbUrl = fallback && fallback.url ? String(fallback.url) : '';
	const fbLabel = fallback && fallback.label ? String(fallback.label) : fbUrl;
	return {
		kind: BOOT_SOURCE_KIND.DEFAULT,
		url: fbUrl,
		label: fbLabel,
		error: rejected,
	};
}

/**
 * Advisory name check for `?guest=` / an uploaded guest.  The bytes are the
 * authority (`validateGuestWasm`); the name is what a user reads, so a `.bin`
 * that really is a module still boots -- with one line saying why the name
 * looked wrong.
 *
 * @returns {string|null} null when the name looks right, else the message
 */
export function guestWasmNameWarning(url) {
	const path = String(url === null || url === undefined ? '' : url).split(/[?#]/)[0];
	const base = path.split('/').pop().toLowerCase();
	if (!base) return 'the guest URL has no file name';
	if (base.endsWith('.wasm')) return null;
	return `the guest is named "${base}", not *.wasm; it boots only if the bytes are a wasm module`;
}

/**
 * The same advisory check for firmware: the HUD accepts `<name>.c6img.gz` (and
 * a bare `<name>.c6img`); the container magic + manifest remain the authority.
 *
 * @returns {string|null}
 */
export function firmwareNameWarning(name) {
	const base = String(name === null || name === undefined ? '' : name)
		.split(/[\\/]/).pop().toLowerCase();
	if (!base) return 'the firmware has no file name';
	if (base.endsWith('.c6img') || base.endsWith('.c6img.gz') || base.endsWith('.gz')) return null;
	return `"${base}" does not end in .c6img or .c6img.gz; it boots only if the container magic and manifest parse`;
}
