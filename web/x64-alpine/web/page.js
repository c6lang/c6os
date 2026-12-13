/*
 * page.js — xterm.js is the c6os TTY.
 *
 * The page is transport only:
 *   - every xterm `onData` string is UTF-8 encoded and pushed raw into the SAB
 *     input ring (no line buffer, no history, no command parsing);
 *   - every byte in the SAB output ring is written to xterm in order;
 *   - the Worker owns c6os, the image VFS and the lifted Alpine BusyBox.
 *
 * There is deliberately no page-side command execution path: the guest wasm
 * contains the program (interactive Alpine BusyBox ash, built by x64lang),
 * and the page cannot add, edit or run anything.  The guest shell's
 * `uya-agent` builtin asks c6os to load the prebuilt uya-agent TUI module;
 * the page only moves keystrokes and terminal bytes.
 *
 * `window.__C6OS` is the acceptance surface used by check-page.mjs:
 *   termText()   -> every byte received from the Worker (guest output + echo)
 *   screenText() -> rendered xterm buffer
 *   type(text)   -> same bytes path as a keyboard onData event
 *   status()     -> SAB counters, worker stage, exit stats
 *   upload(input, name) -> boot from a local .c6img(.gz) firmware file
 *   guest(input, name)  -> boot from a local guest .wasm module
 *   bootSource()        -> which guest/firmware this tab booted, and why
 *
 * The bundled DEFAULT is now one `c6os-x64-alpine-image/2` container
 * (`image/image.c6img.gz`): the docker image's own rootfs plus its own lifted
 * `/bin/busybox` module, so the default boot no longer downloads the
 * `busybox-sh-uya.wasm` guest or the /1 manifest+blob pair.  `?guest=<url>` /
 * `?firmware=<url>` and the HUD upload boxes (also drag-drop) let a user boot
 * their own artifacts, e.g. the dynamic guest of
 * docs/x64lang-dynamic-linking.md §9.  The page fetches/validates a page-side
 * override and hands the Worker the same `guestUrl` / `imageFirmwareBytes`
 * fields it already used; for the default container the Worker downloads and
 * measures it itself under `firmwareUrl`.  Either way the Worker's single
 * fetch->compile->createRuntime path and the container's
 * `/lib/c6os/*.c6wasm` module store are unchanged.
 */
import {
	TTY_LAYOUT,
	TTY_INDEX as I,
	attachTtyViews,
	createTtySab,
} from './tty-layout.mjs';
import {
	INTERRUPT_ACTION,
	LOAD_ASSETS,
	LOAD_INTERRUPT_NOTICE,
	LoadProgressUi,
	chooseBootSource,
	decideInterrupt,
	firmwareNameWarning,
	guestWasmNameWarning,
	parseBootQuery,
	streamFetchBytes,
	validateGuestWasm,
} from './load-progress.mjs';
import { parseFirmwareContainerAny } from './image-firmware.mjs';
import { createImageCache } from './image-cache.mjs';
import {
	HOSTFS,
	createHostFsSab,
	fileSystemAccessSupported,
	forgetHostDir,
	hostDirPermission,
	loadHostDir,
	persistHostDir,
	sendHostCommand,
	validateMountPoint,
} from './hostdir-fs.mjs';
import { HostFsExecutor } from './hostdir-executor.mjs';
/* W3 — the page side of the GUI transport: the same SharedArrayBuffer layout
 * the Worker writes (see web/gui-layout.mjs).  Imported unconditionally, used
 * only when this boot asked for a GUI (`?gui=1` or `__C6OS_PAGE.gui`). */
import {
	GUI_INPUT,
	attachGuiViews,
	createGuiSab,
	encodeInput,
	guiButton,
	guiGeometry,
	guiKeycode,
	guiLocalPoint,
	guiPlace,
	pendingInput as guiPendingInput,
	takeFrame,
} from './gui-layout.mjs';

(() => {
	'use strict';

	/* Optional per-page configuration, set by a small inline script before
	 * this module loads (see index.html). */
	const PAGE = window.__C6OS_PAGE || {};

	/* ---- page build identity ----------------------------------------------
	 * The document loads this module as `./web/page.js?v=<id>`, where <id> is
	 * the content hash tools/wasm-browser/build-x64-alpine.mjs computes over
	 * the page modules.  A query string is a cache key, not a file name, so the
	 * same source tree served without a build step says 'dev' and still runs.
	 *
	 * Why read it from the URL instead of hard-coding it: the staged page.js is
	 * copied byte-for-byte from this file (check-cursor-blink.mjs asserts that),
	 * so the build cannot patch a constant in here.  The module URL is the one
	 * piece of the build the page already carries.
	 *
	 * The value is used for exactly three things, all of them about cache
	 * coherence and none about behaviour:
	 *   - the supervisor Worker URL below gets the same query, so the page and
	 *     the Worker that owns the guest are always the same build (a page.js
	 *     from one deploy next to a Worker from another was the observable
	 *     "nothing changed after a deploy" failure: same name, cached bytes);
	 *   - index.html maps the static tty-layout import to the same query (the
	 *     SAB layout must match the Worker's, so it is versioned with the page);
	 *   - it is displayed in the HUD and on the boot overlay, which is how a
	 *     user answers "did my hard reload actually pick up the new deploy?".
	 * Anything unrecognised is reduced to a display/query-safe token; the id is
	 * never trusted for anything else. */
	function pageBuildId() {
		try {
			const raw = new URL(import.meta.url).searchParams.get('v');
			const clean = String(raw == null ? '' : raw)
				.replace(/[^A-Za-z0-9._-]/g, '')
				.slice(0, 40);
			return clean || 'dev';
		} catch (_) {
			return 'dev';
		}
	}
	const BUILD = pageBuildId();

	/* Host logging is opt-in: `debug: true` in the page config, or the URL
	 * query `?debug=1` / `?debug` / `?debug=true`.  With logging off the page
	 * prints nothing to xterm or the host console; guest bytes are unaffected
	 * and fatal errors always reach the #err box + console.error. */
	const debugParam = new URLSearchParams(location.search).get('debug');
	const DEBUG = PAGE.debug === true ||
		debugParam === '' || debugParam === '1' || debugParam === 'true';
	const enc = new TextEncoder();
	const decoder = new TextDecoder('utf-8');
	const MAX_TRANSCRIPT = 1024 * 1024;
	/* Upload bound: a firmware file larger than this is rejected before it is
	 * read into memory.  The Alpine image is ~8 MB and a big distro rootfs is
	 * tens of MB, so 256 MiB leaves generous headroom without letting a stray
	 * multi-GB file wedge the tab. */
	const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

	/* Asset URLs are configurable as relative strings (document-relative);
	 * the fallbacks are page-module-relative so the page works at a server
	 * root and under a GitHub project-page prefix such as c6os/.  The
	 * Worker receives absolute URLs: its own relative fetches would resolve
	 * against the web/ directory instead of the document. */
	function assetUrl(value, pageRelativeFallback) {
		return value
			? new URL(value, document.baseURI).href
			: new URL(pageRelativeFallback, import.meta.url).href;
	}

	const stateEl = document.getElementById('state');
	const stageEl = document.getElementById('stage');
	/* Build identity is static for the life of this document, so it is written
	 * once, before anything can fail: even a page that never boots can still
	 * answer "which build is this tab running?".  It is text, not a host log
	 * line, so it is not gated by DEBUG. */
	const buildEl = document.getElementById('build');
	const bootBuildEl = document.getElementById('boot-build');
	const buildText = 'build ' + BUILD;
	if (buildEl) buildEl.textContent = buildText;
	if (bootBuildEl) bootBuildEl.textContent = buildText;
	const countersEl = document.getElementById('counters');
	const uploadStatusEl = document.getElementById('upload-status');
	/* Which guest wasm this tab booted (bundled / ?guest= / uploaded), next to
	 * the build id: the same line answers "which build?" and "which guest?".
	 * #boot-guest-source is the same text on the boot overlay. */
	const guestSourceEl = document.getElementById('guest-source');
	const bootGuestSourceEl = document.getElementById('boot-guest-source');
	const guestUploadInput = document.getElementById('guest-upload');
	const hostdirOpenBtn = document.getElementById('hostdir-open');
	const hostdirPointInput = document.getElementById('hostdir-point');
	const hostdirRemountBtn = document.getElementById('hostdir-remount');
	const hostdirUnmountBtn = document.getElementById('hostdir-unmount');
	const hostdirStatusEl = document.getElementById('hostdir-status');
	const isolationEl = document.getElementById('isolation');
	const wedgeEl = document.getElementById('wedge');
	const wedgeTextEl = document.getElementById('wedge-text');
	const wedgeRestartBtn = document.getElementById('wedge-restart');
	const supervisorEl = document.getElementById('supervisor');
	const errEl = document.getElementById('err');
	const termEl = document.getElementById('term');

	/* ---- loading progress ------------------------------------------------- */
	/* One absolute URL per boot asset: the same values are handed to the
	 * Worker, and the retry button replays exactly one of them, so a single
	 * failed fetch never re-downloads the assets that already arrived. */
	/* The uya-agent module as a LEGACY gz-only transfer (its raw form exceeds
	 * the GitHub 100 MB per-file limit); keep the encoding next to the URL so
	 * the Worker gets the right field and the retry button the right URL. */
	const LOAD_AGENT = PAGE.agentGzUrl === null
		? (PAGE.agentUrl === null
			? null
			: { url: assetUrl(PAGE.agentUrl, '../build/uya-agent-tui.wasm'), gzip: false })
		: { url: assetUrl(PAGE.agentGzUrl, '../build/uya-agent-tui.wasm.gz'), gzip: true };

	/* A page that boots a CONTAINER (`firmwareUrl`/`rootfsVersionUrl`) already
	 * holds both wasm modules INSIDE that container: the guest is its
	 * `kind:"image"` row and uya-agent is its `kind:"program"` row.  Both legacy
	 * transfers are dead weight there -- 11.0 MB for the guest and 15.7 MB (+ a
	 * 172.9 MB inflate) for the agent, on every single boot, for bytes the boot
	 * is about to unpack anyway -- so they are not sent to the Worker at all.
	 * The user's report was exactly this: a boot plan that stalled on
	 * "附加资源 (uya-agent gz) 112.3 KB / 15.0 MB" while the container that
	 * already contained that module sat in the OPFS cache.
	 *
	 * The channel stays alive for the two cases that need it: a `/1` page (no
	 * container at all) and an explicit `?guest=`/uploaded guest, which is the
	 * user asking for a DIFFERENT module than the container's. */
	const CONTAINER_BOOT = !!(PAGE.firmwareUrl || PAGE.rootfsVersionUrl);
	const AGENT_URLS = CONTAINER_BOOT ? null : LOAD_AGENT;

	const LOAD_URLS = {
		kernel: assetUrl(PAGE.c6osUrl, '../c6os/build/wasm-load/c6os.wasm'),
		guest: assetUrl(PAGE.guestUrl, '../build/busybox-sh-uya.wasm'),
		agent: AGENT_URLS ? AGENT_URLS.url : null,
		/* The DEFAULT image of this page: ONE `c6os-x64-alpine-image/2`
		 * container holding the whole rootfs AND the image's own lifted
		 * `/bin/busybox` module (built by tools/x64-docker-guest.mjs --firmware
		 * from the docker image's own rootfs, so no separate guest wasm is
		 * downloaded).  It replaces the /1 `image/manifest.json` +
		 * `image/image.bin` pair, which the deployed tree no longer ships. */
		firmware: PAGE.firmwareUrl ? assetUrl(PAGE.firmwareUrl, '../image/image.c6img.gz') : null,
		/* The rootfs VERSION MANIFEST: the only rootfs file the Pages deploy
		 * ships, and the only request a warm boot makes.  The Worker resolves it
		 * through web/rootfs-cache.mjs (version compare -> OPFS hit, or download
		 * + sha256 + atomic write), so `firmware` above is the dev/fallback URL,
		 * not the published byte source. */
		rootfs: PAGE.rootfsVersionUrl ? assetUrl(PAGE.rootfsVersionUrl, '../rootfs-version.json') : null,
		/* Kept as the explicit /1 fallback: used only by a page whose config
		 * has no `firmwareUrl` (a self-hosted tree that still stages the pair). */
		manifest: assetUrl(PAGE.imageManifestUrl, '../image/manifest.json'),
		image: assetUrl(PAGE.imageBlobUrl, '../image/image.bin'),
	};

	const query = new URLSearchParams(location.search);
	/* `?noprogress=1` is the A/B control for the progress-overhead
	 * measurement: the Worker stages the identical boot but posts no per-chunk
	 * samples, and the overlay does no DOM work at all. */
	const PROGRESS = !query.has('noprogress');
	/* Test-only (honest) failure injection: `?fail=<asset id>` makes the FIRST
	 * attempt for that one asset use a URL that 404s; the retry button then
	 * re-runs it against the real URL.  check-load-progress.mjs uses it to
	 * exercise the error/retry path without a broken deployment. */
	const failAsset = query.get('fail');
	const FAIL_FIRST = failAsset && LOAD_URLS[failAsset]
		? {
			id: failAsset,
			url: new URL('./__load-progress-404__/' + failAsset + '.bin', document.baseURI).href,
		}
		: null;

	/* ---- user-supplied guest wasm / firmware ------------------------------
	 * `?guest=<url>` and `?firmware=<url>` are parsed here (before anything
	 * boots) and resolved against `document.baseURI`, exactly like the
	 * configured asset URLs above, so a relative value means "next to this
	 * page" and an absolute http(s) URL means itself.  The priority order
	 * (?guest= / ?firmware=, then an upload in this tab, then the bundled
	 * artifact) and every rejection code live in load-progress.mjs'
	 * chooseBootSource()/validateGuestWasm(), which the Node gate pins. */
	const bootQuery = parseBootQuery(location.search);
	/* A container boot has no separate guest file to name: what runs is the
	 * image's own module, and the label says so from the first boot line (it is
	 * refined to the exact module path once the Worker reports it). */
	const DEFAULT_GUEST = Object.freeze({
		url: LOAD_URLS.guest,
		label: CONTAINER_BOOT
			? 'the container\'s own kind:"image" module'
			: 'bundled busybox-sh-uya.wasm',
	});
	/* The default image, in its honest priority slot (last): an explicit
	 * `?firmware=` wins, then a firmware uploaded/cached in this tab, then the
	 * published rootfs resolved through `rootfs-version.json` (with the
	 * in-tree container as the dev fallback).  The Worker does the version
	 * compare, the download and the OPFS bookkeeping, so the overlay's 重试
	 * button and `?fail=firmware` still reach the image transfer. */
	const DEFAULT_FIRMWARE = LOAD_URLS.rootfs || LOAD_URLS.firmware
		? Object.freeze({
			/* `url` stays the container itself (the dev fallback the Worker may
			 * boot when there is no manifest and no cache); `manifestUrl` is what
			 * a published boot reads first. */
			url: LOAD_URLS.firmware,
			manifestUrl: LOAD_URLS.rootfs || null,
			name: LOAD_URLS.rootfs ? 'rootfs-version.json' : 'image.c6img.gz',
			label: LOAD_URLS.rootfs
				? 'published rootfs (rootfs-version.json + OPFS cache)'
				: 'bundled image/image.c6img.gz (/2 container)',
		})
		: null;

	/* The overlay is part of index.html (visible at first paint); this object
	 * only fills it in.  It must never be able to stop the boot, so a failure
	 * to construct it is logged and ignored. */
	const loadRoot = document.getElementById('boot-loader');
	let loadUi = null;
	try {
		loadUi = new LoadProgressUi({
			root: PROGRESS ? loadRoot : null,
			assets: LOAD_ASSETS,
			onRetry: (id) => retryAsset(id),
		});
		/* Publish window.__C6OS_load immediately: the tests (and anyone
		 * looking) can see the phase machine before the first byte. */
		loadUi.probe();
		if (!PROGRESS && loadRoot) loadRoot.hidden = true;
	} catch (err) {
		console.error('[c6os-page] load-progress UI failed: ' + ((err && err.message) || err));
	}

	/* Boot is "done" for the page when the first guest byte reaches xterm:
	 * that byte is the ash prompt/banner, so the overlay disappears exactly
	 * when the terminal has something real in it, and keystrokes are refused
	 * until then. */
	let bootDone = false;
	/* One loading-screen `^C` notice per boot: the same keystroke pressed
	 * repeatedly must say one thing once (decideInterrupt's `noticed` input,
	 * reset in startWorker for the next boot). */
	let loadInterruptNoticed = false;
	let shellStartedAt = 0;

	function retryAsset(id) {
		if (!worker) return { ok: false, error: 'worker not running' };
		/* `guest` replays whatever this tab decided to boot (bundled URL or a
		 * `?guest=`/upload blob: URL), not the configured default: the retry
		 * belongs to the URL that failed. */
		let url = id === 'guest' ? guestSource.url : (LOAD_URLS[id] || null);
		if (id === 'guest') {
			/* The first retry replays exactly the URL that failed (the honest
			 * "try that again").  A *second* retry of an override falls back to
			 * the original http(s) source: if a browser ever refuses a blob:
			 * fetch from inside the Worker, the Worker can still fetch the
			 * source itself (the page validated those same bytes). */
			const source = guestSource.source;
			const canFallBack = /^https?:/i.test(source) && source !== guestSource.url;
			const fallBack = canFallBack && guestRetryCount >= 1;
			url = fallBack ? source : guestSource.url;
			guestRetryCount += 1;
			if (fallBack) note('guest retry: falling back to the original URL ' + source);
		}
		worker.postMessage({ type: 'retry', id: String(id || ''), url });
		return { ok: true, id, url };
	}

	function finishBoot() {
		if (bootDone) return;
		bootDone = true;
		if (loadUi) {
			if (shellStartedAt) {
				loadUi.finishPhase('shell', performance.now() - shellStartedAt);
			}
			loadUi.finish();
		}
		/* Now the terminal is the thing to look at (and to type into).  The
		 * cursor starts blinking only here: before this point the input gate
		 * is closed (see term.onData), so a blinking cursor would be a lie. */
		try { term.focus(); } catch { /* renderer-only */ }
		armCursorBlink('boot');
		renderHud();
	}

	const status = {
		state: 'BOOT',
		stage: 'initial',
		worker: false,
		/* The build the deploy gave these modules (see pageBuildId above).
		 * Reported here so the acceptance surface can tell a stale tab from a
		 * fresh one without scraping the HUD. */
		build: BUILD,
		crossOriginIsolated: window.crossOriginIsolated === true,
		sabAvailable: typeof SharedArrayBuffer === 'function',
		cols: PAGE.cols || 100,
		rows: PAGE.rows || 30,
		termBytes: 0,
		/* Effective terminal cursor state, owned by armCursorBlink(): true only
		 * while the guest shell exists, the page is visible and the blink
		 * policy is enabled (?noblink=1 turns it off).  xterm draws the
		 * inactive outline by itself while the terminal is not focused. */
		cursorBlink: false,
		cursorInactiveStyle: 'outline',
		error: null,
		meta: null,
		counter: null,
		stats: null,
		exit: null,
		/* Guest software-MMU capability, reported by the Worker after the
		 * guest instance exists: 'soft' | 'none' | null (not yet known).
		 * `mmuApi` lists the exported x64_mmu_* names.  Presence is a
		 * capability claim; it is not proof that every access uses the page
		 * table (see README "Software MMU"). */
		mmu: null,
		mmuApi: [],
		requireSoftMmu: PAGE.requireSoftMmu === true,
		/* Last accepted manual firmware upload: { name, bytes, encoding,
		 * entries, blobBytes, source, cache }.  Bytes is the file size as
		 * read from disk; encoding is 'gzip' for .c6img.gz, 'raw' for a bare
		 * container.  `source` is 'upload' or 'cache' (restored from OPFS on
		 * page load); `cache` is 'cached' | 'not cached' once the background
		 * OPFS write settles.  `uploadError` is the last rejected upload
		 * reason. */
		upload: null,
		uploadError: null,
		uploadMaxBytes: MAX_UPLOAD_BYTES,
		/* Which guest wasm this tab boots and the evidence for it: a copy of
		 * the `guestSource` variable (kind/url/label/source/bytes/sha256/
		 * error).  `guestSourceError` is the last rejected guest (upload or
		 * ?guest=) while `guestSource` still describes what is running. */
		guestSource: null,
		guestSourceError: null,
		/* Host directory mount ("打开本机目录…"): one local directory the user
		 * grants with showDirectoryPicker(), mounted at /host in the guest.
		 * `supported` is the File System Access API probe; `mounted` flips only
		 * when the Worker confirms it installed the mount; `lastError` is the
		 * honest reason nothing is mounted (unsupported browser, cancelled
		 * picker, denied permission). */
		hostDir: {
			supported: fileSystemAccessSupported(),
			point: '/host',
			mounted: false,
			name: '',
			lastError: null,
			/* Stable reason code of the last refusal (see validateMountPoint):
			 * 'root', 'nested', 'image-collision', ... plus the human message in
			 * lastError; null when the last action succeeded. */
			code: null,
			restorable: false,
			permission: null,
			requests: 0,
			ops: 0,
			reads: 0,
			writes: 0,
			bytesRead: 0,
			bytesWritten: 0,
			workerMounts: [],
		},
		/* Non-null while the tty is not being consumed: { seconds, queued,
		 * pendingOut, outQuietSeconds, beat }.  Set by checkLiveness(); shown
		 * in the HUD so "nothing happens when I type" has a reason on screen
		 * instead of a silent dead terminal. */
		wedge: null,
		/* Non-null once the guest process tree is gone (pid-1 fault/trap or a
		 * Worker-level failure): { reason, detail, short, at, rc }.  A dead
		 * guest is the one state that is *not* a stall and still needs a
		 * restart control, so it gets its own field and its own HUD text. */
		guestFault: null,
		/* Non-null once the guest process tree exited *without* a Worker-level
		 * error: { reason, short, at, rc }.  `exit` in the shell, or a pid-1
		 * death the guest's own stack guard turned into a diagnosable exit,
		 * ends in DONE — where there is nothing left to type at — so the same
		 * notice + restart control is rendered from here. */
		guestGone: null,
		/* The last automatic recovery the page performed, and why:
		 * { kind, at, unread, beatAgeMs, toPromptMs }.  `kind` is
		 * 'interrupt-undeliverable' when a queued ^C could not reach a
		 * spinning guest (no syscall, so no host hook can run) and the only
		 * honest recovery is a restart. */
		recovery: null,
		/* Non-null once a `^C` was refused because the page was still loading:
		 * { at, dropped, source }.  There is no restart and no queued byte
		 * behind it (see decideInterrupt / checkLiveness); this is the honest
		 * record of the keystroke the user pressed and what happened to it. */
		loadInterrupt: null,
		/* What the supervisor Worker (its own thread) measured: the last
		 * event, a bounded history, and whether it asked for a restart while
		 * this thread could not run.  Filled from `supervisor-event`
		 * messages; see supervisor.js. */
		supervisor: {
			ready: false,
			sampleMs: 0,
			pageSilentMs: 0,
			last: null,
			events: [],
			restartRequest: null,
			error: null,
		},
		workerLog: [],
	};

	/* Cursor policy (the whole story is in the "cursor blink" block below):
	 * `cursorBlink` starts false because the input gate is still closed until
	 * the shell prompt exists, and armCursorBlink() turns it on at finishBoot.
	 * When the terminal is not focused xterm draws `cursorInactiveStyle`
	 * instead - 'outline' is xterm's own default and is written out here so
	 * the unfocused look is a decision, not a default we happened to inherit. */
	const term = new Terminal({
		cols: status.cols,
		rows: status.rows,
		scrollback: 5000,
		cursorBlink: false,
		cursorInactiveStyle: 'outline',
		// Guest bytes already carry the CRLF the tty line discipline's OPOST
		// adds; a real terminal must not rewrite the stream.
		convertEol: false,
		fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
		fontSize: 14,
		/* lineHeight is a CLIPPING decision, not a spacing one.  xterm sizes a
		 * cell as floor(charHeight * lineHeight) and the DOM renderer gives every
		 * row `height: <cell>px; line-height: <cell>px; overflow: hidden`, so any
		 * glyph ink below the cell is deleted.  DejaVu Sans Mono is the only
		 * family in this stack that exists on Linux, and at 14px its normal line
		 * box is 16px with '_' drawn from 2.76 to 3.30px BELOW the baseline (glyph
		 * yMin -483 / yMax -403 of 2048 units - the bar's bottom edge sits exactly
		 * on the hhea descent line).  At 1.0 that is a 16px cell, the baseline
		 * lands at 13px and the underscore's one painted device-pixel row is
		 * [16,17) - wholly below the row, so every '_' rendered as a blank space
		 * while letters and box drawing were fine.  1.2 makes a 19px cell
		 * (baseline 14px, underscore ink [17,18)) with a pixel to spare; 1.1875 is
		 * the exact floor for that pixel, and a bare 1.15 (cell 18px) leaves zero
		 * margin.  No vertical padding is added to the glyphs: the cell is the
		 * only thing that moves.  Pinned by tests/check-term-lineheight-node.mjs. */
		lineHeight: 1.2,
		theme: {
			background: '#0b0e13',
			foreground: '#d7dce5',
			cursor: '#9ecbff',
			selectionBackground: '#264f78',
			black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
			blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
			brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b',
			brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6',
			brightCyan: '#29b8db', brightWhite: '#e5e5e5',
		},
	});
	term.open(termEl);
	/* No auto-focus here: the boot overlay covers the terminal and the page
	 * takes focus only once the shell prompt exists (finishBoot).  A click
	 * still focuses it while the overlay is up - harmless, the input gate in
	 * term.onData keeps those bytes out of a guest that is not running yet. */
	termEl.addEventListener('mousedown', () => term.focus());

	/* ---- caret idle suppression (what makes the blinking cursor cheap) ---- */
	/* xterm puts keyboard input in a hidden <textarea>.  While that textarea
	 * is focused AND editable, Chrome blinks its (invisible, off-screen) caret
	 * about twice a second, and every caret tick runs a main-thread lifecycle
	 * that re-styles any active CSS animation - including the cursor blink
	 * below.  That is worth ~2 style recalcs/s for a cursor that changes
	 * twice a second, forever.  While the user is not typing we therefore make
	 * the textarea readOnly: focus and keydown handling are unchanged (xterm
	 * sends each key from keydown, and we have measured the guest still
	 * receives it), but Chrome stops the caret timer, so the composited cursor
	 * animation costs no style recalcs at all.
	 *
	 * Any real input turns the textarea editable again *before* the browser
	 * acts on that event, so IME composition and paste keep their normal
	 * editable path; compositionstart..compositionend are never allowed to idle
	 * out from under an open composition.  The helper textarea is 0x0,
	 * off-screen and opacity:0 - its readOnly state is not user-visible. */
	const CARET_IDLE_MS = 400;
	const helperTextarea = termEl.querySelector('.xterm-helper-textarea');
	let caretIdleTimer = 0;
	let caretComposing = false;

	function caretIdleNow() {
		if (!helperTextarea || caretComposing) return;
		helperTextarea.readOnly = true;
	}

	function caretActive() {
		if (!helperTextarea) return;
		/* disableStdin is xterm's own reason to keep the textarea readOnly. */
		if (term.options.disableStdin !== true) helperTextarea.readOnly = false;
		if (caretIdleTimer) clearTimeout(caretIdleTimer);
		caretIdleTimer = setTimeout(() => {
			caretIdleTimer = 0;
			caretIdleNow();
		}, CARET_IDLE_MS);
	}

	if (helperTextarea) {
		/* Capture phase: we run before xterm's own handlers, so the textarea is
		 * already editable when the event's default action (composition/paste)
		 * is evaluated. */
		for (const name of ['keydown', 'keyup', 'beforeinput', 'input', 'paste',
			'cut', 'copy', 'focus', 'pointerdown']) {
			helperTextarea.addEventListener(name, caretActive, true);
		}
		helperTextarea.addEventListener('compositionstart', () => {
			caretComposing = true;
			caretActive();
		}, true);
		helperTextarea.addEventListener('compositionupdate', caretActive, true);
		helperTextarea.addEventListener('compositionend', () => {
			caretComposing = false;
			caretActive();
		}, true);
		helperTextarea.addEventListener('blur', () => {
			caretComposing = false;
			if (caretIdleTimer) { clearTimeout(caretIdleTimer); caretIdleTimer = 0; }
			helperTextarea.readOnly = true;
		}, true);
		caretIdleNow();
	}

	/* ---- cursor blink ------------------------------------------------------ */
	/* A real terminal blinks its cursor while you are typing into it and shows
	 * a hollow (inactive) cursor when it does not have focus.  xterm already
	 * implements both halves: the blink is a CSS animation on the cursor cell
	 * and it is applied only while the terminal textarea has focus; otherwise
	 * the renderer draws `cursorInactiveStyle` ('outline').  The animation
	 * itself is replaced in index.html: xterm 6 animates the cursor cell's
	 * `background-color`/`color`, which Chrome recalculates style for on every
	 * animation frame (~60 recalcs/s); the page's rule swaps in a compositor-only
	 * `opacity` blink, and the caret idle suppression above keeps the focused
	 * textarea's caret timer from dragging it back onto the main thread.
	 * What is left for the page is a *policy* on top of that, because two of
	 * its states must not blink even when the terminal has focus:
	 *
	 *   - before the guest shell exists the input gate below is still closed,
	 *     so a blinking cursor would claim "type here" while every byte is
	 *     dropped.  `cursorBlink` therefore starts false and is armed by
	 *     finishBoot(), which is also the moment the terminal takes focus;
	 *   - a hidden page (background tab) must not keep the cursor animation
	 *     (and its repaint wakeups) alive: cursorBlink is switched off while
	 *     document.visibilityState is 'hidden' and back on when it is shown.
	 *
	 * Every state change goes through armCursorBlink(), which recomputes the
	 * flag from those three inputs only.  That is what keeps the guest-output,
	 * reboot (term.reset()) and focus-handover paths from leaving it off: none
	 * of them may write cursorBlink directly.
	 *
	 * `?noblink=1` is the honest A/B control for measuring the idle cost: the
	 * identical page and guest, with the blink policy disabled. */
	const CURSOR_BLINK = PAGE.cursorBlink !== false && !query.has('noblink');
	/* The inactive look is a decision: xterm's default outline, kept. */
	const CURSOR_INACTIVE_STYLE = 'outline';
	let cursorBlinkWanted = false;

	function pageVisible() {
		return document.visibilityState !== 'hidden';
	}

	/* Returns the effective cursorBlink value now in force.  Focus is not an
	 * input: xterm itself suppresses the animation while the terminal is not
	 * focused.  `reason` is only used for the ?debug=1 log line. */
	function armCursorBlink(reason) {
		const on = CURSOR_BLINK && bootDone && pageVisible();
		if (on !== cursorBlinkWanted) {
			cursorBlinkWanted = on;
			try {
				term.options.cursorBlink = on;
			} catch { /* renderer-only */ }
			if (DEBUG) {
				console.log('[c6os-page] cursor blink ' + (on ? 'on' : 'off') +
					(reason ? ' (' + reason + ')' : ''));
			}
		}
		status.cursorBlink = on;
		return on;
	}

	document.addEventListener('visibilitychange', () => {
		armCursorBlink('visibility');
		/* A hidden tab is throttled by Chromium: its silence must not be read
		 * as an unresponsive thread (see supervisor.js). */
		supPost({ type: 'visibility', hidden: !pageVisible() });
	});

	/* ---- geometry: the terminal follows the page -------------------------- */
	/* The page used to be pinned to 100x30, so only a small block of a normal
	 * viewport was used and the guest was told the same wrong size through
	 * the SAB COLS/ROWS words (the adapter answers TIOCGWINSZ from them).
	 * fitTerminal() sizes xterm to the #term box; it runs once after open()
	 * and *before* the Worker starts, so the guest's very first windowSize()
	 * already matches the page, then again on window resize / font load. */
	const FIT = Object.freeze({
		minCols: 20, maxCols: 300,
		minRows: 5, maxRows: 120,
		fallbackCellW: 9, fallbackCellH: 18,
	});

	/* Cell metrics live in the renderer's dimensions (xterm >= 5).  Before
	 * the first render / before the webfont lands they can be absent, so a
	 * conservative default keeps the fit in a sane range; the fonts.ready
	 * re-fit replaces it with real metrics. */
	function cellSize() {
		try {
			const core = term._core;
			const dims = core && core._renderService && core._renderService.dimensions;
			const cell = dims && dims.css && dims.css.cell;
			if (cell && cell.width > 0 && cell.height > 0) {
				return { w: cell.width, h: cell.height };
			}
		} catch {
			/* xterm internals moved: fall through to the default */
		}
		return { w: FIT.fallbackCellW, h: FIT.fallbackCellH };
	}

	function clampInt(value, lo, hi) {
		const n = Math.floor(Number(value) || 0);
		return Math.max(lo, Math.min(hi, n));
	}

	/* Usable pixels of #term: its client box minus the CSS padding, or the
	 * window minus the HUD when the container has no measurable box. */
	function fitBox() {
		if (termEl) {
			const cs = getComputedStyle(termEl);
			const w = termEl.clientWidth -
				(parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
			const h = termEl.clientHeight -
				(parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
			if (w > 0 && h > 0) return { w, h };
		}
		const hud = document.getElementById('hud');
		const hudH = hud ? hud.getBoundingClientRect().height : 30;
		return {
			w: Math.max(0, window.innerWidth || 1280),
			h: Math.max(0, (window.innerHeight || 900) - hudH),
		};
	}

	function fitTerminal() {
		const cell = cellSize();
		const box = fitBox();
		const cols = clampInt(box.w / cell.w, FIT.minCols, FIT.maxCols);
		const rows = clampInt(box.h / cell.h, FIT.minRows, FIT.maxRows);
		/* #term is a fixed full-viewport box in index.html, so only xterm is
		 * resized to fill it: the element keeps its CSS size and the pixel
		 * size is never written, which would fight the CSS layout. */
		term.resize(cols, rows); /* -> onResize -> SAB COLS/ROWS + RESIZE_SEQ */
		status.cols = cols;
		status.rows = rows;
		renderHud();
		return { cols, rows, cell, box };
	}

	let fitTimer = 0;
	function scheduleFit() {
		if (fitTimer) clearTimeout(fitTimer);
		fitTimer = setTimeout(() => { fitTimer = 0; fitTerminal(); }, 80);
	}
	window.addEventListener('resize', scheduleFit);
	/* The monospace cell changes once the webfont (if any) has loaded; the
	 * first fit may therefore run on fallback metrics. */
	if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
		document.fonts.ready.then(() => scheduleFit()).catch(() => {});
	}
	if (typeof ResizeObserver === 'function' && termEl) {
		/* Only re-fit when the container box really changed, so the observer
		 * cannot loop on the resize it just caused. */
		let observedW = 0;
		let observedH = 0;
		const observer = new ResizeObserver(() => {
			if (termEl.clientWidth === observedW && termEl.clientHeight === observedH) return;
			observedW = termEl.clientWidth;
			observedH = termEl.clientHeight;
			scheduleFit();
		});
		observer.observe(termEl);
	}

	let ctrl = null;
	let inRing = null;
	let outRing = null;
	let worker = null;
	let transcript = '';
	let pendingInput = [];
	let drainTimer = 0;
	let flushTimer = 0;
	/* Last accepted manual firmware: { name, sourceBytes: Uint8Array (the
	 * file as read from disk, kept for the HUD only), container: Uint8Array
	 * (the DECOMPRESSED firmware container), encoding, entries, blobBytes }.
	 * startWorker() sends the container and never gunzips again; the same
	 * object is also what the OPFS cache stores, so a restart/reload reuses the
	 * inflated bytes instead of copying-and-inflating the upload each time. */
	let pendingImage = null;
	/* The guest wasm this tab boots, and where it came from:
	 *   kind    'default' (bundled build/busybox-sh-uya.wasm) | 'query'
	 *           (?guest=) | 'upload' (a file picked/dropped in this tab)
	 *   url     what the Worker is given as `guestUrl`: the bundled URL, or a
	 *           `blob:` URL of the validated override bytes
	 *   label   what the user calls it (file name / ?guest= value)
	 *   source  the original URL or file name, for display and for the
	 *           "is this really not the bundled guest?" question
	 *   bytes / sha256 / validated  the evidence the validation ran
	 *   error   { source, code, message, label } of the last REJECTED
	 *           override, or null.  A rejected override never changes `url`:
	 *           the bundled guest stays bootable.
	 * A restart (firmware upload, wedge restart, liveness recovery) reuses
	 * this object, so an override survives the boot that replaced the image. */
	let guestSource = {
		kind: 'default',
		url: DEFAULT_GUEST.url,
		label: DEFAULT_GUEST.label,
		source: '',
		bytes: 0,
		sha256: '',
		validated: false,
		error: null,
	};
	/* The last `?guest=` fetch: { url, bytes, sha256, error }.  Fetched and
	 * validated once per document, so a restart (or a rejected firmware
	 * upload) never downloads 11 MB again. */
	let queryGuest = null;
	/* The last uploaded guest: { bytes, label }.  In memory only: a reload is
	 * the way back to the bundled guest (nothing is persisted). */
	let uploadedGuest = null;
	/* `blob:` URLs created for override bytes.  Revoked only when a new
	 * override replaces them, i.e. after the previous Worker was stopped, so a
	 * Worker can never lose the URL it is still fetching. */
	let guestBlobUrls = [];
	/* How many times the guest row was retried since the last successful
	 * prepare: the first retry replays the same URL, a second one of an
	 * override falls back to the original http(s) source (see retryAsset). */
	let guestRetryCount = 0;
	/* Lazily created OPFS image cache handle (web/image-cache.mjs).  OPFS being
	 * absent is not an error: every operation then returns null and the page
	 * keeps the old in-memory behaviour. */
	let imageCache = null;
	function getImageCache() {
		if (imageCache === null) {
			try {
				imageCache = createImageCache();
			} catch {
				imageCache = false;
			}
		}
		return imageCache || null;
	}
	/* One upload at a time; a second change event while inflating is ignored. */
	let uploadBusy = false;
	/* Set only once the page's prerequisites hold (http(s), isolated, SAB) and
	 * the initial Worker has been started: an upload before that is rejected
	 * instead of trying to boot a Worker that cannot run. */
	let pageReady = false;

	/* ---- page log lines (host console, NOT guest output) ----------------- */
	/* Host lines are queued until the guest's OUT ring is empty, so the page
	 * never interleaves a "[c6os] ..." line in the middle of guest output that
	 * is still in flight.  They are also kept out of `transcript`. */
	const hostQueue = [];
	function flushHost() {
		if (ctrl) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			if (head !== tail) return;
		}
		while (hostQueue.length) term.write(hostQueue.shift());
	}
	function hostLine(text) {
		if (!DEBUG) return;
		hostQueue.push('\x1b[2m[c6os] ' + String(text).replace(/\r?\n/g, '\r\n\x1b[2m[c6os] ') + '\x1b[0m\r\n');
		flushHost();
	}

	/* User-action feedback for the host-directory mount.  Unlike hostLine() it
	 * is not gated by ?debug: mounting a directory is something the user just
	 * did, and its confirmation has to be visible.  It is written straight to
	 * the terminal stream (where the user is looking) and kept out of
	 * `transcript`, which stays guest output only. */
	function hostNotice(text) {
		const line = '[c6os] ' + String(text);
		note(line);
		try {
			term.write('\r\n\x1b[2m' + line + '\x1b[0m\r\n');
		} catch { /* renderer-only */ }
	}

	function note(line) {
		const text = String(line);
		status.workerLog.push(text);
		if (status.workerLog.length > 200) status.workerLog.shift();
		if (DEBUG) console.log('[c6os-page] ' + text);
	}

	/* The guest this tab booted, next to the build id.  `status.guestSourceError`
	 * (a just-rejected upload) and `guestSource.error` (a rejected ?guest=) are
	 * both shown in the warning colour *while the active guest is still
	 * listed*: "guest: bundled … · rejected x.wasm: EBADMAGIC …" is the honest
	 * sentence for "your file did not boot, the default did". */
	function renderGuestSource() {
		const g = guestSource;
		status.guestSource = {
			kind: g.kind,
			label: g.label,
			source: g.source,
			url: g.url,
			bytes: g.bytes,
			sha256: g.sha256,
			validated: g.validated,
			error: g.error ? { ...g.error } : null,
		};
		const parts = ['guest: ' + (g.kind === 'default'
			? DEFAULT_GUEST.label
			: (g.kind === 'image'
				? 'image ' + g.label + ' (.c6wasm, the container\'s own module)'
				: (g.kind === 'query' ? '?guest=' + g.label : 'uploaded ' + g.label)))];
		if (g.bytes) parts.push(g.bytes + ' B');
		if (g.sha256) parts.push('sha256 ' + g.sha256.slice(0, 12) + '…');
		const rejection = status.guestSourceError || g.error;
		if (rejection) {
			parts.push('rejected ' + (rejection.label ? rejection.label + ': ' : '') +
				rejection.code + ' ' + String(rejection.message || '').slice(0, 90));
		}
		const text = parts.join(' · ');
		const short = text.length > 120 ? text.slice(0, 119) + '…' : text;
		const title = text + (g.source && g.kind !== 'default'
			? '\nsource: ' + g.source + '\nworker guestUrl: ' + g.url
			: '\nworker guestUrl: ' + g.url);
		if (guestSourceEl) {
			guestSourceEl.textContent = short;
			guestSourceEl.title = title;
			guestSourceEl.dataset.bad = rejection ? '1' : '0';
		}
		if (bootGuestSourceEl) {
			bootGuestSourceEl.textContent = short;
			bootGuestSourceEl.title = title;
			bootGuestSourceEl.dataset.bad = rejection ? '1' : '0';
		}
	}

	function renderHud() {
		stateEl.textContent = status.state;
		stateEl.className = status.state === 'DONE' ? 'ok' : status.state === 'FAILED' ? 'bad' : '';
		stageEl.textContent = status.stage ? '/ ' + status.stage : '';
		/* The agent-launch endpoint decision lives in the HUD, not only in
		 * the terminal stream (the TUI paints over that line): a bare launch
		 * has no endpoint, and that is a configuration fact, not a network
		 * failure.  Set from the worker's `[agent] …` log line. */
		if (status.agentNotice) stageEl.textContent += ' · agent: no endpoint';
		isolationEl.className = status.crossOriginIsolated && status.sabAvailable ? 'ok' : 'bad';
		let isolationText = status.crossOriginIsolated && status.sabAvailable
			? 'crossOriginIsolated'
			: 'NOT isolated';
		/* Compact MMU capability indicator.  Only shown once the Worker has
		 * reported it; the text is UI, not a host log. */
		if (status.mmu === 'soft' || status.mmu === 'none') {
			isolationText += ' · MMU ' + status.mmu;
		}
		isolationEl.textContent = isolationText;
		if (ctrl) {
			countersEl.textContent =
				`write ${Atomics.load(ctrl, I.C6_WRITE_CALLS)} calls / ${Atomics.load(ctrl, I.C6_WRITE_BYTES)} B` +
				` · echo ${Atomics.load(ctrl, I.TTY_ECHO_BYTES)} B` +
				` · read ${Atomics.load(ctrl, I.READ_CALLS)} calls / ${Atomics.load(ctrl, I.GUEST_IN_BYTES)} B`;
		}
		if (uploadStatusEl) {
			const uploaded = status.upload;
			let cacheNote = '';
			if (uploaded) {
				if (uploaded.source === 'cache') cacheNote = ' · restored from image cache';
				else if (uploaded.source === 'query') cacheNote = ' · ?firmware= override';
				else if (uploaded.source === 'default') cacheNote = ' · default image';
				else if (uploaded.cache === 'cached') cacheNote = ' · cached in OPFS';
				else if (uploaded.cache === 'not cached') cacheNote = ' · not cached';
			}
			const moduleNote = uploaded && uploaded.modules
				? ', ' + uploaded.modules + ' modules'
				: '';
			uploadStatusEl.textContent = uploaded
				? '· image ' + uploaded.name + ' (' + uploaded.encoding + ', ' +
					uploaded.entries + ' files, ' + uploaded.blobBytes + ' B' +
					moduleNote + ')' + cacheNote
				: (status.uploadError ? '· image override rejected: ' + status.uploadError : '');
			uploadStatusEl.dataset.bad = status.uploadError ? '1' : '0';
		}
		renderGuestSource();
		/* Host directory: the unmount button only exists while something is
		 * mounted, and the status line stays silent until there is news. */
		if (hostdirStatusEl) {
			const h = status.hostDir;
			hostdirStatusEl.textContent = h.lastError
				? '· host dir: ' + h.lastError
				: (h.mounted ? '· ' + h.point + ' ← ' + (h.name || 'local dir') : '');
			/* A refusal is shown in a warning colour until the next success. */
			hostdirStatusEl.dataset.bad = h.lastError ? '1' : '0';
		}
		if (hostdirUnmountBtn) hostdirUnmountBtn.hidden = status.hostDir.mounted !== true;
		if (hostdirRemountBtn) hostdirRemountBtn.hidden = status.hostDir.mounted !== true;
		/* "Nothing happens when I type" gets a visible reason: either the tty has
		 * bytes nothing is reading (a guest that is spinning or suspended), or
		 * the guest process tree is gone.  Both are shown here, in the one
		 * place the user looks, and both keep the restart button reachable:
		 * a FAILED guest used to hide the only control that could bring it
		 * back (see setGuestFault). */
		if (wedgeEl) {
			const w = status.wedge;
			const f = status.guestFault || status.guestGone;
			wedgeEl.hidden = !w && !f;
			if (f && wedgeTextEl) {
				wedgeTextEl.textContent = '客机已退出：' + f.short;
			} else if (w && wedgeTextEl) {
				wedgeTextEl.textContent = '客机 ' + w.seconds + ' 秒未读输入' +
					(w.queued ? '（' + w.queued + ' B 排队）' : '');
			}
		}
		/* The supervisor's own thread measured something this thread could not
		 * (a page-thread block, or a guest stall inside one).  Surface it as
		 * its own HUD item so it is never confused with the live notice. */
		if (supervisorEl) {
			const s = status.supervisor;
			if (s.last) {
				supervisorEl.hidden = false;
				supervisorEl.textContent = s.error
					? '监督: 失败 ' + s.error
					: (s.last.kind === 'page-unresponsive'
						? '监督: 页面线程停摆 ' + s.last.seconds + ' s' +
							(s.last.guestStalled ? '（客机同时未读输入 ' + s.last.guestStalled.unread + ' B）' : '')
						: '监督: 客机 ' + s.last.seconds + ' s 未读输入' +
							(s.last.whilePageBlocked ? '（页面线程停摆期间）' : ''));
			} else {
				supervisorEl.hidden = true;
				supervisorEl.textContent = '';
			}
		}
		document.title = (PAGE.title || 'c6os') + ' · ' + status.state;
	}

	function setState(next, extra) {
		status.state = next;
		if (extra) Object.assign(status, extra);
		renderHud();
		/* The supervisor judges "stalled" differently per run state (a DONE
		 * or BOOTING guest is not a stalled one), so it is told. */
		supState();
	}

	function showErr(text) {
		errEl.style.display = 'block';
		errEl.textContent = String(text);
	}

	function clearErr() {
		errEl.style.display = 'none';
		errEl.textContent = '';
	}

	function fail(message) {
		status.error = String(message);
		setState('FAILED');
		showErr(status.error);
		/* The overlay must not cover the reason: a page-level failure (no
		 * COOP/COEP, no SharedArrayBuffer, a fatal Worker error) is shown in
		 * #err, which sits under the loader in z-order. */
		if (loadUi) loadUi.dismiss(status.error);
		console.error('[c6os-page] FAILED: ' + status.error);
	}

	/* The guest's whole process tree is gone (pid 1 trapped, the guest Worker
	 * failed).  This is a FAILED page too, but unlike a page-level failure it
	 * is recoverable in place: the image, the SAB and the granted host
	 * directory all survive a Worker restart.  `finished` used to disarm the
	 * liveness notice for a FAILED page, which hid the only restart control --
	 * so the reason is recorded here, the notice is re-rendered from
	 * `status.guestFault`, and checkLiveness() no longer has to carry it. */
	function setGuestFault(reason, detail) {
		const text = String(reason || 'guest fault');
		const short = text.split(/\r?\n/)[0].slice(0, 160) || 'guest fault';
		status.guestFault = {
			reason: text,
			detail: detail ? String(detail).slice(0, 4000) : '',
			short,
			at: Date.now(),
			rc: status.exit ? status.exit.rc : null,
		};
		/* Not a stall: there is no guest left to read those bytes. */
		status.wedge = null;
		status.error = text;
		setState('FAILED');
		showErr(text);
		if (loadUi) loadUi.dismiss(text);
		note('guest fault: ' + short);
		console.error('[c6os-page] guest fault: ' + short);
	}

	/* The guest's process tree is gone but nothing threw: the shell called
	 * `exit`, or the guest's own stack guard turned a runaway recursion into a
	 * diagnosable exit (`x64lang: bad guest address …`).  The state is DONE and
	 * there is no shell to type at, so the same notice + 重启客机 the fault
	 * path uses has to stay on screen — before this, `exit` and a guarded pid-1
	 * death left the page with no in-place recovery at all.  Not a failure: the
	 * state stays DONE, only the reason is recorded. */
	function setGuestGone(rc) {
		const code = typeof rc === 'number' ? rc : null;
		const short = '退出码 ' + (code === null ? '未知' : code);
		status.guestGone = {
			reason: 'guest exit_group(' + (code === null ? '?' : code) + ')',
			short,
			at: Date.now(),
			rc: code,
		};
		/* Not a stall: there is no guest left to read those bytes. */
		status.wedge = null;
		note('guest gone: exit_group(' + (code === null ? '?' : code) + ')');
	}

	/* An upload is rejected *without* touching the running guest: the page
	 * validates the file before it terminates anything, so the old shell keeps
	 * working and only the #err box reports the bad file.  This deliberately
	 * does not move `state` to FAILED (that would claim the live guest died). */
	function failUpload(message) {
		status.uploadError = 'image upload rejected: ' + String(message);
		showErr(status.uploadError);
		/* An ordinary bad file is not a host log line: #err + status carry it.
		 * Only ?debug=1 mirrors it to the console (the page's hygiene rule is
		 * "no host logging by default"). */
		if (DEBUG) console.error('[c6os-page] ' + status.uploadError);
		renderHud();
	}

	/* ---- input ring ------------------------------------------------------ */
	function pushBytes(bytes) {
		if (!ctrl) {
			pendingInput.push(bytes);
			return 0;
		}
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) return off;
			const n = Math.min(free, bytes.length - off, 4096);
			const start = head & TTY_LAYOUT.inputMask;
			const first = Math.min(n, TTY_LAYOUT.inputCap - start);
			inRing.set(bytes.subarray(off, off + first), start);
			if (n > first) inRing.set(bytes.subarray(off + first, off + n), 0);
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		if (worker) worker.postMessage({ type: 'poke' });
		return off;
	}

	function flushPendingInput() {
		if (!ctrl || !pendingInput.length) return;
		const queue = pendingInput;
		pendingInput = [];
		for (const chunk of queue) pushBytes(chunk);
	}

	/* Raw keyboard path: no local echo, no line editing.  The Worker's c6os
	 * tty host applies canonical mode/ECHO/ICRNL exactly like a tty driver.
	 * Until the shell prompt exists the terminal is not usable: the loader
	 * owns the screen and these bytes are dropped instead of queueing up for
	 * a guest that has not started. */
	term.onData((data) => {
		if (!bootDone) {
			/* The loader owns the screen: keystrokes are refused, not queued
			 * (see the comment above).  A `^C` is the one case worth saying out
			 * loud, because it is a request the page cannot honour without
			 * throwing away the boot the user is watching — before this, a
			 * queued `^C` plus the loader's legitimately frozen worker
			 * heartbeat was misread as a wedged guest and *restarted* the
			 * boot.  It is dropped, with one notice per boot. */
			if (!loadInterruptNoticed && String(data).indexOf('\x03') >= 0) {
				loadInterruptNoticed = true;
				reportLoadInterrupt({ dropped: 0, source: 'input-gate' });
			}
			return;
		}
		const n = pushBytes(enc.encode(String(data)));
		if (n) status.lastInputBytes = n;
	});

	term.onResize(({ cols, rows }) => {
		status.cols = cols;
		status.rows = rows;
		if (ctrl) {
			Atomics.store(ctrl, I.COLS, cols);
			Atomics.store(ctrl, I.ROWS, rows);
			Atomics.add(ctrl, I.RESIZE_SEQ, 1);
			Atomics.notify(ctrl, I.RESIZE_SEQ);
		}
		renderHud();
	});

	/* ---- liveness watchdog (idle-freeze fix) -----------------------------
	 * The page is allowed to be slow; it is not allowed to lie.  A Worker that
	 * a browser froze, reclaimed or never scheduled again delivers no event at
	 * all, so `worker.onerror` never fires and keystrokes disappear silently.
	 * The honest signal is the SAB: typed bytes that are still unconsumed
	 * (IN_HEAD != IN_TAIL) while the Worker heartbeat (WORKER_BEAT) has not
	 * moved for STALL_MS mean no thread is reading this terminal.  Either the
	 * guest is spinning in a CPU-bound command (it never syscalls) or nothing
	 * is running any more; both are worth saying out loud, and the second is
	 * only recoverable by restarting the guest. */
	const STALL_MS = 4000;
	/* How long a queued ^C may stay unread before the page concludes that no
	 * host code will ever run in this guest (see escalateInterrupt).  The
	 * ordinary paths are two orders of magnitude faster: a guest inside
	 * read(0) takes the byte in ~100 ms, and a guest that syscalls takes it at
	 * the next host poll point (adapter._checkInterrupt). */
	const INTERRUPT_GRACE_MS = 1000;
	let lastBeat = -1;
	let lastBeatAt = Date.now();
	let lastOutAt = Date.now();
	/* Set while a restart is in flight so the first guest byte after it can be
	 * charged to the recovery that caused it. */
	let recoveryAt = 0;
	/* When the queued-VINTR scan first saw the byte.  The grace period is
	 * measured from the *later* of the last heartbeat and this moment, so a
	 * guest that is merely between two syscalls still gets a full second to
	 * reach the next host poll point after the key was pressed. */
	let interruptSeenAt = 0;

	/* Is the page still loading — i.e. is there no interactive prompt yet?
	 *
	 * Derived from the state machine the page already has, not from a new
	 * ad-hoc flag, and deliberately true for *every* boot:
	 *   - before the first start (pageReady) or without a Worker there is
	 *     nothing to type at;
	 *   - `bootDone` is set by the first guest byte (the ash prompt/banner),
	 *     and startWorker() resets it, so it covers the window after the guest
	 *     begins running but before it has anything to read at;
	 *   - the Worker's own `stage` messages walk prepare → fetch →
	 *     instantiate → running, so a restart is loading again even though the
	 *     overlay (a one-shot, web/load-progress.mjs) has already been
	 *     dismissed.  'exited' is not loading: the guest ran and is gone, and
	 *     a queued byte then has no reader for a different (already reported)
	 *     reason. */
	function loadingPhase() {
		if (!pageReady || !worker) return true;
		if (!bootDone) return true;
		return status.stage !== 'running' && status.stage !== 'exited';
	}

	/* Drop everything still queued in the IN ring.  During a load nothing
	 * legitimate can be there — the input gate in term.onData is closed until
	 * the prompt — so this is the same "refused, not queued" rule the first
	 * boot has always had.  It exists as its own step because a byte can still
	 * reach the ring through `__C6OS.type()`/`pushBytes` (the acceptance API
	 * does not go through the gate), and leaving it there would hand the shell
	 * a surprise SIGINT the moment it starts reading.  The tail is advanced
	 * with a compare-exchange, so it can never move backwards across a
	 * concurrent consume by the Worker. */
	function dropQueuedInput() {
		if (!ctrl) return 0;
		let dropped = 0;
		for (;;) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const n = Math.max(0, head - tail);
			if (n === 0) break;
			if (Atomics.compareExchange(ctrl, I.IN_TAIL, tail, head) === tail) {
				dropped += n;
				Atomics.notify(ctrl, I.IN_TAIL);
				break;
			}
		}
		return dropped;
	}

	/* The one honest statement about a `^C` pressed while the page is loading:
	 * refused, dropped, nothing restarted, and the download the user watched is
	 * still there.  It is said where the user is looking — the overlay while it
	 * is up, the terminal stream otherwise (a restart boots with the overlay
	 * already dismissed) — and recorded in the page log either way. */
	function reportLoadInterrupt(detail) {
		const dropped = Math.max(0, Number(detail && detail.dropped) || 0);
		const quiet = !!(detail && detail.quiet);
		status.loadInterrupt = {
			at: Date.now(),
			dropped,
			source: String((detail && detail.source) || 'liveness'),
		};
		/* The log line is per event (it carries the byte count that was
		 * actually thrown away); only the user-facing notice is throttled to
		 * one per boot by `quiet`. */
		note('^C during load (' + status.loadInterrupt.source + '): refused' +
			(dropped ? ', ' + dropped + ' B dropped' : '') + '; no restart');
		if (quiet) return;
		if (loadUi && loadUi.visible && typeof loadUi.notice === 'function') {
			loadUi.notice(LOAD_INTERRUPT_NOTICE);
		} else {
			hostNotice(LOAD_INTERRUPT_NOTICE);
		}
		renderHud();
	}

	/* Is an unconsumed VINTR (0x03) still sitting in the IN ring?  Read-only:
	 * the line discipline lives in the Worker, and the page only needs to know
	 * whether the byte is still queued.  Cost: two Atomics.loads when the ring
	 * is empty (the common case), a short scan of the queued bytes otherwise. */
	function queuedInterrupt() {
		if (!ctrl || !inRing) return false;
		const head = Atomics.load(ctrl, I.IN_HEAD);
		const tail = Atomics.load(ctrl, I.IN_TAIL);
		let avail = Math.max(0, head - tail);
		if (avail <= 0) return false;
		avail = Math.min(avail, TTY_LAYOUT.inputCap);
		let at = tail & TTY_LAYOUT.inputMask;
		for (let i = 0; i < avail; i += 1) {
			if (inRing[at] === 0x03) return true;
			at = (at + 1) & TTY_LAYOUT.inputMask;
		}
		return false;
	}

	/* `^C` must always get the user back to a prompt.
	 *
	 *  - inside read(2): the Worker's line discipline turns the byte into
	 *    SIGINT and the prompt comes back in ~100 ms;
	 *  - inside a loop that makes syscalls: the adapter consumes the byte at
	 *    the next host poll point (_checkInterrupt) and queues SIGINT for the
	 *    process that is running, pid 1 included;
	 *  - inside a loop that makes *no* syscall: no host code runs at all, so
	 *    the byte cannot become a signal -- it stays in the ring and the guest
	 *    keeps the CPU.  Nothing guest-side can fix that without preemption
	 *    (the preempt guest is not shipped, docs/x64lang-preempt*).
	 *
	 * The third case is where this escalates: when a ^C has been sitting in
	 * the ring for INTERRUPT_GRACE_MS *and* the worker heartbeat has not moved
	 * (no thread is reading this terminal), the page does the only thing that
	 * can honour the keystroke -- it restarts the guest (the same action as
	 * 重启客机, which the user just asked for in the only way they can).  The
	 * grace period and the frozen-beat condition are what keep it from firing
	 * on the two working paths, so a pending byte is never stolen from a guest
	 * that is about to read it. */
	function escalateInterrupt(queued, quietMs) {
		/* Never while loading: the frozen beat of a worker that is fetching,
		 * inflating or instantiating is the loader working, not a guest that
		 * refuses to read, and a restart there would throw away the boot the
		 * user is watching (decideInterrupt() already refuses it, this is the
		 * second lock on the same door). */
		if (!pageReady || !worker || loadingPhase()) return false;
		const at = Date.now();
		status.recovery = {
			kind: 'interrupt-undeliverable',
			at,
			unread: queued,
			beatAgeMs: Math.round(quietMs),
			toPromptMs: null,
		};
		recoveryAt = at;
		status.wedge = null;
		note('^C undeliverable: ' + queued + ' B still queued, worker beat frozen for ' +
			Math.round(quietMs) + ' ms; restarting the guest');
		hostNotice('^C 送不进客机：它在跑一段不让出 CPU、也不做系统调用的循环（' +
			queued + ' B 输入没人读）。已按 ^C 重启客机，屏幕上的命令会丢失。');
		stopWorker();
		startWorker();
		return true;
	}

	function checkLiveness(drained) {
		if (!ctrl || !status.worker) return;
		const now = Date.now();
		const beat = Atomics.load(ctrl, I.WORKER_BEAT);
		if (beat !== lastBeat) {
			lastBeat = beat;
			lastBeatAt = now;
		}
		if (drained) lastOutAt = now;
		const queued = Math.max(0, Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
		const pendingOut = Math.max(0, Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
		const quietMs = now - lastBeatAt;
		const finished = status.state === 'DONE' || status.state === 'FAILED';
		const guestRunning = Atomics.load(ctrl, I.GUEST_STATE) === 1;
		/* ^C first: it is the user's own request and must not wait for the
		 * 4 s stall budget.  Checked only while the guest is still "running"
		 * in the SAB, so a boot or an exited guest cannot be restarted by a
		 * stale keystroke. */
		const interruptQueuedNow = queued > 0 && queuedInterrupt();
		if (!interruptQueuedNow) interruptSeenAt = 0;
		if (interruptQueuedNow && !interruptSeenAt) interruptSeenAt = now;
		/* One decision, two phases (decideInterrupt in load-progress.mjs):
		 * while the loader still owns the screen a queued `^C` belongs to
		 * nobody -- it is swallowed with one notice instead of restarting the
		 * boot the user is watching -- and once the prompt exists the rule
		 * above is unchanged. */
		const decision = decideInterrupt({
			loading: loadingPhase(),
			ready: pageReady && !!worker,
			interruptQueued: interruptQueuedNow,
			guestRunning,
			waitedMs: now - Math.max(lastBeatAt, interruptSeenAt),
			graceMs: INTERRUPT_GRACE_MS,
			noticed: loadInterruptNoticed,
		});
		if (decision.action === INTERRUPT_ACTION.SWALLOW) {
			const dropped = dropQueuedInput();
			interruptSeenAt = 0;
			/* A refused keystroke is not a stall: the loader is working. */
			if (status.wedge) {
				status.wedge = null;
				renderHud();
			}
			if (decision.notice) loadInterruptNoticed = true;
			reportLoadInterrupt({ dropped, source: 'liveness', quiet: decision.notice === null });
			return;
		}
		if (decision.action === INTERRUPT_ACTION.RESTART) {
			if (escalateInterrupt(queued, quietMs)) return;
		}
		/* A ^C is in flight but the guest has not taken it (yet): either it is
		 * about to reach a host poll point (the beat moves and any notice
		 * clears on its own), or the escalation above restarts it.  Reporting
		 * the keystroke the user just pressed as "unread input" would be the
		 * wrong diagnosis, and a one-second flash of the notice is noise. */
		if (interruptQueuedNow) return;
		const stuck = !finished && queued > 0 && quietMs >= STALL_MS;
		if (stuck) {
			const seconds = Math.round(quietMs / 1000);
			const first = !status.wedge;
			status.wedge = {
				seconds,
				queued,
				pendingOut,
				outQuietSeconds: Math.round((now - lastOutAt) / 1000),
				beat: beat | 0,
			};
			if (first) {
				note('stall: ' + queued + ' typed byte(s) unread for ' + seconds + ' s; worker beat stopped at ' + (beat | 0));
				hostNotice('客机 ' + seconds + ' 秒没有读取输入（Worker 心跳停止）：' +
					'可能它正在跑一条不让出 CPU 的命令，也可能浏览器把 Worker 挂起/回收了。' +
					'命令跑完会自己恢复；一直不动就点“重启客机”。');
			}
			renderHud();
		} else if (status.wedge && (queued === 0 || quietMs < STALL_MS)) {
			status.wedge = null;
			renderHud();
		}
	}

	/* ---- output ring ----------------------------------------------------- */
	/* One drain pass.  Returns true when bytes were consumed.
	 *
	 * OUT_NOTIFY is cleared *before* OUT_HEAD/OUT_TAIL are read: the Worker
	 * only posts its `tty-out` message on a 0 -> 1 transition, so a write that
	 * lands between "clear" and "read" is either seen here or re-posts, and a
	 * write during the drain re-posts too.  No lost wakeup, no polling. */
	function drain() {
		if (!ctrl || !outRing) return false;
		Atomics.store(ctrl, I.OUT_NOTIFY, 0);
		flushPendingInput();
		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		if (head === tail) return false;
		const len = Math.min(head - tail, TTY_LAYOUT.outputCap);
		const bytes = new Uint8Array(len);
		const start = tail & TTY_LAYOUT.outputMask;
		const first = Math.min(len, TTY_LAYOUT.outputCap - start);
		bytes.set(outRing.subarray(start, start + first), 0);
		if (len > first) bytes.set(outRing.subarray(0, len - first), first);
		const nextTail = tail + len;
		Atomics.store(ctrl, I.OUT_TAIL, nextTail);
		Atomics.notify(ctrl, I.OUT_TAIL);
		Atomics.store(ctrl, I.OUT_ACK_BYTES, nextTail);
		const text = decoder.decode(bytes, { stream: true });
		if (text) {
			transcript += text;
			if (transcript.length > MAX_TRANSCRIPT) {
				transcript = transcript.slice(-Math.floor(MAX_TRANSCRIPT * 0.75));
			}
			term.write(text);
			status.termBytes += bytes.length;
			renderHud();
			/* First guest byte after a recovery = the new shell's prompt: this
			 * is the number the HUD/report quotes for "^C to prompt". */
			if (recoveryAt && status.recovery) {
				status.recovery.toPromptMs = Date.now() - recoveryAt;
				recoveryAt = 0;
			}
			/* First guest byte = the shell prompt (or the ash banner): the
			 * boot overlay has done its job and the terminal takes over. */
			finishBoot();
		}
		flushHost();
		return true;
	}

	/* The event-driven pump: called from the Worker's `tty-out` message, from
	 * a visibility/resume transition, and from the 200 ms backstop.  Message
	 * tasks are not timers, so this keeps running in a hidden tab -- the
	 * reason a backgrounded page no longer freezes (see tty-layout.mjs). */
	function pumpNow(reason) {
		if (!ctrl) return;
		flushPendingInput();
		const drained = drain();
		flushHost();
		checkLiveness(drained, reason);
	}

	function screenText() {
		try {
			const buffer = term.buffer.active;
			const lines = [];
			for (let i = 0; i < buffer.length; i += 1) {
				const row = buffer.getLine(i);
				lines.push(row ? row.translateToString(true) : '');
			}
			while (lines.length && lines[lines.length - 1] === '') lines.pop();
			return lines.join('\n');
		} catch {
			return '';
		}
	}

	/* ---- worker messages ------------------------------------------------- */
	function handleMessage(message) {
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'phase':
				/* Loader phase transitions from the Worker: 'begin' before the
				 * real work, 'done' with the measured elapsed ms. */
				if (loadUi) {
					if (message.state === 'begin') loadUi.begin(message.phase);
					else loadUi.finishPhase(message.phase, message.ms);
				}
				return;
			case 'asset':
				/* One streamed sample (throttled in the Worker): the overlay
				 * coalesces them into one animation-frame DOM update. */
				if (loadUi) loadUi.asset(message);
				return;
			case 'asset-error':
				note('load error: ' + (message.id || '?') + ' ' + (message.url || '') +
					' ' + (message.status ? 'HTTP ' + message.status : '') +
					(message.message ? ' ' + message.message : ''));
				if (loadUi && PROGRESS) {
					loadUi.fail({
						phase: message.phase,
						id: message.id,
						label: message.label,
						url: message.url,
						status: message.status,
						message: message.message,
					});
				} else {
					fail('asset ' + (message.id || '?') + ' failed: ' + (message.url || '') +
						' ' + (message.status ? 'HTTP ' + message.status : message.message));
				}
				return;
			case 'asset-retry':
				note('retrying ' + (message.id || '?') + ' ' + (message.url || ''));
				return;
			case 'stage':
				status.stage = message.stage;
				if (message.stage === 'running') shellStartedAt = performance.now();
				renderHud();
				return;
			case 'meta':
				status.meta = { image: message.image, wasm: message.wasm, guest: message.guest || null };
				/* The default container is downloaded by the Worker, so this is
				 * where the page learns what it actually got.  Recorded in the
				 * same `status.upload` shape an upload uses, with source
				 * 'default' (never written to the OPFS image cache: the bundled
				 * container is fetched again on the next load). */
				if (message.image && message.image.source === 'default' && message.image.firmware) {
					const fw = message.image.firmware;
					status.upload = {
						name: fw.name,
						bytes: fw.transferBytes || fw.containerBytes,
						encoding: fw.encoding,
						entries: message.image.entries,
						blobBytes: message.image.blobBytes,
						modules: fw.modules,
						source: 'default',
						/* The published rootfs is cached in its own OPFS slot
						 * (web/rootfs-cache.mjs), keyed by the manifest version --
						 * not in the upload cache, so a version bump can never be
						 * shadowed by an uploaded image. */
						cache: fw.version
							? (fw.transferBytes
								? 'rootfs ' + fw.version + ' downloaded'
								: 'rootfs ' + fw.version + ' from OPFS (no download)')
							: 'not cached',
					};
					status.uploadError = null;
					if (fw.notice) note('rootfs: ' + fw.notice);
				}
				/* A `/2` container carries the guest itself: say so, with the
				 * evidence (module sha256 + the sha256 of the native ELF it was
				 * lifted from), instead of "bundled busybox-sh-uya.wasm", which
				 * this boot did not fetch.  A rejected ?guest=/upload stays
				 * visible through guestSource.error. */
				if (message.guest && message.guest.source === 'firmware') {
					guestSource = {
						kind: 'image',
						url: null,
						label: message.guest.path || '/bin/busybox',
						source: (message.image && message.image.firmware && message.image.firmware.url)
							|| (message.image && message.image.firmware && message.image.firmware.name)
							|| 'image container',
						bytes: message.guest.bytes,
						sha256: message.guest.sha256 || '',
						validated: true,
						error: guestSource.error || null,
					};
				}
				hostLine(`guest wasm ${message.wasm.guestBytes} B; kernel ${message.wasm.c6osBytes} B` +
					/* Where the kernel came from: an OPFS restore costs no
					 * network at all, and a download is now also a write to
					 * the cache the next boot will read.  Without this the
					 * line read the same on both, which is exactly the
					 * "why is it downloading again?" report. */
					(message.wasm.c6osCached
						? ` (OPFS 缓存, 0 B 下载 · 还原 ${message.wasm.c6osRestoreMs || 0} ms)`
						: ` (${message.wasm.c6osTransferBytes || 0} B 下载, 已写入 OPFS)`) +
					(message.wasm.agentBytes
						? `; agent module ${message.wasm.agentBytes} B via ${message.wasm.agentEncoding || 'raw'}` +
							(message.wasm.agentEncoding === 'gzip'
								? ` (${message.wasm.agentTransferBytes} B fetched, ` +
									`${(100 * message.wasm.agentTransferBytes / message.wasm.agentBytes).toFixed(1)}%)`
								: '')
						: ''));
				hostLine(`VFS ${message.image.entries} entries, image blob ${message.image.blobBytes} B, ` +
					`writable ${message.image.writable.join(' ')}` +
					(message.image.imageRef ? `, image ${message.image.imageRef}` : '') +
					(message.image.firmware
						? `, container ${message.image.firmware.name} ${message.image.firmware.containerBytes} B`
						: ''));
				renderHud();
				return;
			case 'log':
				/* The agent's launch notice is a user-facing fact (no endpoint
				 * was configured), not debug output: it is shown in the
				 * terminal and kept in the HUD even without ?debug
				 * (hostNotice() also records it via note()).  Every other
				 * host line stays debug-only (hostLine). */
				if (String(message.line).startsWith('[agent] ')) {
					hostNotice(message.line);
					/* Only the "no endpoint configured" line is a HUD state;
					 * an offline-mode line (or any other agent line) clears
					 * that marker instead of leaving it stale. */
					status.agentNotice = String(message.line).includes('no endpoint configured')
						? String(message.line)
						: null;
					renderHud();
				} else {
					note(message.line);
					hostLine(message.line);
				}
				return;
			case 'booted':
				status.counter = message.counter;
				if (message.mmu) {
					status.mmu = typeof message.mmu === 'string' ? message.mmu : message.mmu.mode;
					status.mmuApi = Array.isArray(message.mmuApi)
						? message.mmuApi
						: (Array.isArray(message.mmu.api) ? message.mmu.api : []);
				}
				renderHud();
				hostLine(`kernel ready: ${message.counter.envImports} host imports, ` +
					`${message.counter.kernelMemory} B linear memory; guest memory ` +
					`${message.counter.guestMemory} B`);
				hostLine(`guest program (built into the wasm by x64lang): ${PAGE.program || "busybox sh -c 'echo hi; ls /'"}`);
				hostLine('input path: xterm onData -> SAB IN ring -> c6os tty host (echo + canonical line).');
				if (Array.isArray(PAGE.bootNotes)) {
					for (const noteLine of PAGE.bootNotes) hostLine(noteLine);
				} else {
					hostLine('the guest command is non-interactive (sh -c): its stdin is not read;');
					hostLine('typed keys are still processed and echoed by the TTY line discipline.');
				}
				return;
			case 'exit':
				status.exit = message;
				status.stats = message.stats || null;
				if (message.stats && message.stats.mmu) {
					status.mmu = message.stats.mmu;
					if (Array.isArray(message.stats.mmuApi)) status.mmuApi = message.stats.mmuApi;
				}
				if (message.error) {
					/* The guest died inside itself (pid 1 trap): report it and
					 * keep the restart control, which is the only recovery. */
					setGuestFault(message.error);
					return;
				}
				hostLine(`guest exit_group(${message.rc}) after ${message.elapsedMs} ms; ` +
					`c6_wasm_write ${message.stats.c6WriteBytes} B in ${message.stats.c6WriteCalls} calls`);
				hostLine('guest process has exited. This terminal is now the c6os tty host only ' +
					'(keystrokes are echoed and counted; no shell is running).');
				setGuestGone(message.rc);
				setState('DONE');
				return;
			case 'echo':
				renderHud();
				return;
			case 'tty-out':
				/* The Worker has bytes in the OUT ring: this message *is* the
				 * pump.  A message task is not a timer, so it still runs in a
				 * hidden/backgrounded tab (and unlike setInterval it costs
				 * nothing while the guest is idle).  It is also the reason the
				 * tty is never waiting on the page's timers. */
				pumpNow();
				return;
			case HOSTFS.MSG_REQUEST:
				/* The guest Worker is parked in Atomics.wait on the bridge SAB:
				 * this must always answer, even after an unmount, or the guest's
				 * syscall only ends on the bridge timeout. */
				status.hostDir.requests += 1;
				if (lastHostExecutor) {
					void lastHostExecutor.serve(message);
				}
				return;
			case 'hostdir-status':
				hostDirPatch({ workerMounts: Array.isArray(message.mounts) ? message.mounts : [] });
				return;
			case 'gui-ready':
				/* The Worker accepted the transport and started a server: the
				 * numbers are what a reader needs to know the canvas sizes and
				 * the configure will offer. */
				guiInfo = message;
				note(`gui: server ${message.width}x${message.height}, ` +
					`${message.slots} slot(s) x ${message.frames} frame(s)`);
				return;
			case 'gui-window':
				/* map / focus / title / resize / close / unmap for one toplevel. */
				guiWindowMessage(message);
				renderHud();
				return;
			case 'gui-frame':
				/* Pixels are already in the shared buffer: this message says
				 * "take one".  Take it here rather than only on the next
				 * animation frame: a client that exits right after its last
				 * commit is unmapped in the same task queue, so a blit that
				 * waited for the frame boundary would find no window and the
				 * final frame would never reach the canvas.  The rAF loop
				 * still runs afterwards for every later frame. */
				guiBlitAll();
				guiKick();
				return;
			case 'gui-status':
				guiInfo = Object.assign({}, guiInfo, message);
				renderHud();
				return;
			case 'error':
				fail(message.error || 'worker error');
				return;
			default:
				note('worker message ' + JSON.stringify(message).slice(0, 240));
		}
	}

	/* ---- supervisor: the watchdog that is not on this thread ---------------
	 * Everything above runs on the page's main thread, and so does every way
	 * the user could react to a stall.  A synchronous loop here therefore
	 * freezes the observer together with the observed (measured: an injected
	 * 6 s page-thread loop ran no timer at all, so no notice could appear).
	 * `supervisor.js` is a dedicated Worker that watches the same SAB from
	 * outside this thread, is pinged by the 200 ms pump backstop, owns the
	 * guest Worker handle (so it can terminate it) and reports one event per
	 * episode.  Its messages queue while this thread is blocked and are
	 * delivered the moment it runs again: that is how a page-thread stall
	 * becomes visible at all.
	 *
	 * The page still decides *what* to boot and *when* to restart (it owns the
	 * image, the upload bytes and the host-directory grant); the supervisor
	 * only observes, relays and, when asked, terminates. */
	let supervisor = null;
	/* Monotonic guest generation, stamped by the supervisor on every relayed
	 * message: a message that arrives after its guest was replaced describes a
	 * process tree that no longer exists and must not touch this page's state
	 * (an old guest's `exit {error}` arriving during a fresh boot would
	 * otherwise paint a fault over a healthy shell). */
	let guestEpoch = 0;
	const SUPERVISOR_PAGE_SILENT_MS = 1500;
	const SUPERVISOR_MAX_EVENTS = 16;

	function supPost(message, transfer) {
		if (!supervisor) return false;
		try {
			supervisor.postMessage(message, transfer || undefined);
			return true;
		} catch (err) {
			status.supervisor.error = String((err && err.message) || err);
			return false;
		}
	}

	function startSupervisor(sab) {
		if (!supervisor) {
			try {
				/* The guest Worker is created by the supervisor, so versioning
				 * this URL is what keeps page.js and the guest host on the same
				 * build: `?v=` is the same content hash the document loaded this
				 * page with, and a query string is a cache key. */
				supervisor = new Worker(
					new URL('./supervisor.js?v=' + encodeURIComponent(BUILD), import.meta.url),
					{
						type: 'module',
						name: 'c6os-supervisor',
					});
			} catch (err) {
				status.supervisor.error = 'cannot start: ' + String((err && err.message) || err);
				note('supervisor: ' + status.supervisor.error);
				return;
			}
			supervisor.onmessage = (event) => handleSupervisorMessage(event.data);
			supervisor.onmessageerror = () => {
				status.supervisor.error = 'supervisor message could not be deserialized';
			};
			supervisor.onerror = (event) => {
				if (typeof event.preventDefault === 'function') event.preventDefault();
				status.supervisor.error = String((event && event.message) || 'supervisor error');
				note('supervisor: ' + status.supervisor.error);
				renderHud();
			};
		}
		supPost({
			type: 'watch',
			sab,
			ctrlInts: TTY_LAYOUT.ctrlInts,
			stallMs: STALL_MS,
			pageSilentMs: SUPERVISOR_PAGE_SILENT_MS,
			state: status.state,
			guestAlive: !!worker,
		});
		supPost({ type: 'visibility', hidden: !pageVisible() });
	}

	/* The page -> supervisor half of the liveness channel.  `page-beat` is the
	 * only periodic message (5/s from the pump backstop, and nothing at all
	 * while the tab is hidden where timers are throttled by design). */
	function supBeat() {
		supPost({ type: 'page-beat' });
	}

	function supState() {
		supPost({ type: 'state', state: status.state, guestAlive: !!worker });
	}

	function handleSupervisorMessage(message) {
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'supervisor-ready':
				status.supervisor.ready = true;
				status.supervisor.sampleMs = message.sampleMs | 0;
				status.supervisor.pageSilentMs = message.pageSilentMs | 0;
				status.supervisor.error = null;
				renderHud();
				return;
			case 'supervisor-state':
				status.supervisor.ready = message.running === true;
				status.supervisor.sampleMs = message.sampleMs | 0;
				status.supervisor.pageSilentMs = message.pageSilentMs | 0;
				status.supervisor.probe = {
					pageBeatAgeMs: message.pageBeatAgeMs,
					beatAgeMs: message.beatAgeMs,
					unread: message.unread,
					guestStalled: message.guestStalled,
					pageStalled: message.pageStalled,
				};
				if (Array.isArray(message.events)) status.supervisor.events = message.events.slice(-SUPERVISOR_MAX_EVENTS);
				renderHud();
				return;
			case 'supervisor-event': {
				const event = message.event || {};
				status.supervisor.last = event;
				status.supervisor.events.push(event);
				if (status.supervisor.events.length > SUPERVISOR_MAX_EVENTS) status.supervisor.events.shift();
				note('supervisor: ' + event.kind + ' ' + JSON.stringify({
					seconds: event.seconds, blockedMs: event.blockedMs,
					unread: event.unread, whilePageBlocked: event.whilePageBlocked,
				}));
				/* The notice is a HUD element (not terminal output): this fires
				 * exactly when the page thread starts running again after the
				 * block the event describes. */
				renderHud();
				return;
			}
			case 'supervisor-restart-request':
				/* The supervisor saw a stalled guest *while this thread could
				 * not run*.  It may not restart on its own (a long command is
				 * the user's call), so it asks: the notice is already up (the
				 * stalled bytes are still queued) and 重启客机 is the consent. */
				status.supervisor.restartRequest = {
					kind: (message.event && message.event.kind) || 'guest-stall',
					at: Date.now(),
					event: message.event || null,
				};
				note('supervisor: restart requested (' + status.supervisor.restartRequest.kind + ')');
				renderHud();
				return;
			case 'supervisor-error':
				status.supervisor.error = String(message.message || 'supervisor error');
				note('supervisor: ' + status.supervisor.error);
				renderHud();
				return;
			case 'guest-message':
				if (message.epoch) {
					if (message.epoch < guestEpoch) return;
					guestEpoch = message.epoch;
				}
				handleMessage(message.data);
				return;
			case 'guest-error':
				if (message.epoch && message.epoch < guestEpoch) return;
				if (message.epoch) guestEpoch = message.epoch;
				setGuestFault('Worker error: ' + String(message.message || 'unknown') +
					(message.filename ? ' at ' + message.filename + ':' + message.lineno : ''));
				return;
			case 'guest-stopped':
				note('supervisor: guest stopped (' + (message.reason || 'stop') + ')');
				return;
			default:
				return;
		}
	}

	/* The guest Worker is created by the supervisor (so the handle lives where
	 * a page-thread wedge cannot take it down with the page) and messages are
	 * relayed both ways.  This object is the page's whole view of it: the same
	 * postMessage/terminate surface the code below already used. */
	function createGuestLink() {
		return {
			postMessage(message, transfer) {
				if (!message || typeof message !== 'object') return;
				if (message.type === 'start') supPost({ type: 'guest-start', message }, transfer);
				else supPost({ type: 'guest-post', message }, transfer);
			},
			terminate() {
				supPost({ type: 'guest-stop', reason: 'page stopWorker' });
			},
		};
	}

	/* Tear the current Worker down and reset the page-side TTY state.  Only
	 * called once an upload has been fully validated, so a rejected file never
	 * reaches this path and the old guest keeps running. */
	function stopWorker() {
		if (drainTimer) { clearInterval(drainTimer); drainTimer = 0; }
		if (flushTimer) { clearInterval(flushTimer); flushTimer = 0; }
		if (ctrl) {
			try {
				Atomics.store(ctrl, I.PAGE_CLOSED, 1);
				Atomics.notify(ctrl, I.OUT_TAIL);
				Atomics.notify(ctrl, I.IN_HEAD);
			} catch { /* the old SAB is irrelevant now */ }
		}
		if (worker) {
			try { worker.postMessage({ type: 'close' }); } catch { /* already gone */ }
			try { worker.terminate(); } catch { /* already gone */ }
			worker = null;
		}
		status.worker = false;
		ctrl = null;
		inRing = null;
		outRing = null;
		/* The GUI died with the old Worker: close every canvas so a stale
		 * window never outlives the process that drew it, and drop the views so
		 * the next boot allocates a fresh transport. */
		guiCloseAll();
		guiInfo = null;
		guiViews = null;
		guiSab = null;
		guiGeom = null;
		pendingInput = [];
		hostQueue.length = 0;
		transcript = '';
		status.termBytes = 0;
		status.meta = null;
		status.counter = null;
		status.stats = null;
		status.exit = null;
		status.mmu = null;
		status.mmuApi = [];
		status.wedge = null;
		/* A new guest is a new chance: the old fault/recovery record would
		 * describe a process tree that no longer exists. */
		status.guestFault = null;
		status.guestGone = null;
		clearErr();
		/* A fresh Worker starts with a fresh heartbeat: do not carry the old
		 * one's stall age into the new boot. */
		lastBeat = -1;
		lastBeatAt = Date.now();
		lastOutAt = Date.now();
		interruptSeenAt = 0;
		/* The new guest gets a clean screen; the old transcript would otherwise
		 * mix two different root filesystems in termText(). */
		try {
			if (typeof term.reset === 'function') term.reset();
			else term.clear();
		} catch { /* renderer-only */ }
		/* term.reset() re-renders the screen; the blink flag survives it (it
		 * lives in the options, not the buffer), but re-asserting it here is
		 * what keeps a reboot from being the one path that leaves it off. */
		armCursorBlink('reset');
	}

	/* ---- page GUI: one <canvas> per xdg_toplevel (milestone W3) ---------
	 * The Worker owns the Wayland server and writes pixels into the shared
	 * buffer this section allocates; the page owns the windows: a title bar, a
	 * close button, the cascade position, and the blit.  Nothing here speaks
	 * Wayland — the messages are `{type:'gui-window', op}` + `{type:'gui-frame'}`
	 * and input goes back as encoded ring events (`{type:'gui-input'}` is only
	 * the wake-up; see web/gui-layout.mjs).
	 *
	 * Off unless asked (`?gui=1` or `__C6OS_PAGE.gui`): the transport is a
	 * multi-megabyte SharedArrayBuffer, and a page that only runs a terminal
	 * must not pay for it.  W4 flips the default. */
	const GUI_ON = query.get('gui') === '1' || PAGE.gui === true;
	/* Programs the page can install into the Worker's execve module store on
	 * request (`?<param>=<url>`, see startWorker).  A table, not two copies of
	 * the same block: the path and argv are what `execve` matches, the param is
	 * the only thing a URL can be attached to. */
	/* Extra programs the page installs into the module store before boot.
	 *
	 * `param` carries the URL (?wlDemo=./build/wl-demo.wasm.gz).  `pathParam`
	 * carries an OPTIONAL guest path (?wlDemoPath=/usr/local/bin/wl-demo):
	 * the firmware container already ships /usr/bin/wl-demo as a
	 * kind:"program" row and the module store refuses a second install of a
	 * path that exists (image-firmware.mjs: "already installed"), so a caller
	 * that wants to run its own build has to name a path of its own instead of
	 * shadowing the firmware one.  Only an absolute path under /usr/ is
	 * accepted; anything else is logged and the default path is kept. */
	const DEMO_PROGRAMS = [
		{ param: 'wlDemo', pathParam: 'wlDemoPath', path: '/usr/bin/wl-demo',
			argv: ['wl-demo'] },
		{ param: 'wlInputDemo', pathParam: 'wlInputDemoPath',
			path: '/usr/bin/wl-input-demo', argv: ['wl-input-demo'] },
	];
	const DEMO_PATH_RE = /^\/usr\/(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$/;

	/* The guest path for one program: the ?<pathParam>= override when it is a
	 * plain absolute /usr/ path, the default otherwise.  argv[0] follows the
	 * basename so `execve` and the shell agree on the name. */
	function demoGuestPath(prog) {
		const want = (prog.pathParam && (query.get(prog.pathParam)
			|| PAGE[prog.pathParam])) || '';
		if (!want) return prog.path;
		if (!DEMO_PATH_RE.test(want) || want.indexOf('..') >= 0) {
			log('program: ignoring ' + prog.pathParam + '=' + want
				+ ' (want an absolute path under /usr/), keeping ' + prog.path);
			return prog.path;
		}
		return want;
	}
	const guiWins = new Map();
	let guiGeom = null;
	let guiSab = null;
	let guiViews = null;
	let guiRoot = null;
	let guiRaf = 0;
	let guiInfo = null;
	const GUI_BAR_H = 22;

	function guiStyle() {
		if (document.getElementById('gui-style')) return;
		const style = document.createElement('style');
		style.id = 'gui-style';
		style.textContent = [
			'#gui-root{position:fixed;inset:0;z-index:30;pointer-events:none;overflow:hidden}',
			'#gui-root>.c6win{position:absolute;display:flex;flex-direction:column;',
			'pointer-events:auto;background:#10151c;border:1px solid #2c3a4d;border-radius:6px;',
			'box-shadow:0 8px 24px rgba(0,0,0,.45);min-width:64px;min-height:24px}',
			'#gui-root>.c6win[data-focus="1"]{border-color:#2472c8}',
			'#gui-root .c6bar{display:flex;align-items:center;gap:6px;height:22px;padding:0 6px;',
			'flex:none;font:12px/1.2 system-ui,sans-serif;color:#cfe3f7;background:#18222e;',
			'border-bottom:1px solid #223040;cursor:move;user-select:none}',
			'#gui-root .c6ttl{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
			'#gui-root .c6close{flex:none;width:18px;height:18px;padding:0;border:0;border-radius:4px;',
			'background:transparent;color:#8ea6bf;font:14px/1 system-ui,sans-serif;cursor:pointer}',
			'#gui-root .c6close:hover{background:#2b3b4f;color:#fff}',
			'#gui-root canvas{display:block;image-rendering:pixelated;outline:none}',
		].join('');
		document.head.appendChild(style);
	}

	/* The transport for one boot: allocate the buffer, keep the views for the
	 * blit, and hand the SAME buffer to the Worker (never transferred: a
	 * SharedArrayBuffer is shared, not moved). */
	function guiCreateTransport() {
		if (!GUI_ON) return null;
		try {
			const slots = Math.min(32, Math.max(1, parseInt(query.get('guiSlots'), 10) || 4));
			const frames = Math.min(8, Math.max(2, parseInt(query.get('guiFrames'), 10) || 2));
			const maxWidth = Math.min(4096, Math.max(64,
				parseInt(query.get('guiMaxW'), 10) || 1280));
			const maxHeight = Math.min(4096, Math.max(64,
				parseInt(query.get('guiMaxH'), 10) || 800));
			guiGeom = guiGeometry({ slots, frames, maxWidth, maxHeight });
			guiSab = createGuiSab(guiGeom);
			guiViews = attachGuiViews(guiSab, guiGeom);
			return { sab: guiSab, geom: guiGeom };
		} catch (err) {
			note('gui: transport unavailable: ' + String((err && err.message) || err));
			guiGeom = null;
			guiSab = null;
			guiViews = null;
			return null;
		}
	}

	function guiDestroyWindow(id) {
		const w = guiWins.get(id | 0);
		if (!w) return false;
		if (w.el && w.el.parentNode) w.el.parentNode.removeChild(w.el);
		guiWins.delete(w.id);
		/* Catch the ring up so a recycled slot never blits a dead window's
		 * last frame. */
		const sv = guiViews && guiViews.slots[w.slot];
		if (sv) {
			const S = guiViews.slotIndex;
			Atomics.store(sv.ctrl, S.TAIL, Atomics.load(sv.ctrl, S.HEAD));
		}
		return true;
	}

	function guiCloseAll() {
		if (guiRaf) { cancelAnimationFrame(guiRaf); guiRaf = 0; }
		for (const id of [...guiWins.keys()]) guiDestroyWindow(id);
		if (guiRoot && guiRoot.parentNode) guiRoot.parentNode.removeChild(guiRoot);
		guiRoot = null;
	}

	/* One window: title bar (drag + close) over a canvas that is exactly the
	 * client's buffer size, so a pixel of the app is a pixel of the canvas. */
	function guiCreateWindow(message) {
		if (!guiViews) return null;
		guiStyle();
		if (!guiRoot) {
			guiRoot = document.createElement('div');
			guiRoot.id = 'gui-root';
			document.body.appendChild(guiRoot);
		}
		const w = {
			id: message.win | 0,
			slot: message.slot | 0,
			title: String(message.title || ''),
			appId: String(message.appId || ''),
			cw: Math.max(1, Math.min(message.width || guiGeom.maxWidth, guiGeom.maxWidth)),
			ch: Math.max(1, Math.min(message.height || guiGeom.maxHeight, guiGeom.maxHeight)),
			x: 0, y: 0, seq: 0, focused: false,
			el: null, bar: null, ttl: null, close: null, canvas: null,
			ctx: null, stage: null, img: null,
		};
		const el = document.createElement('div');
		el.className = 'c6win';
		el.dataset.win = String(w.id);
		el.tabIndex = 0;
		const bar = document.createElement('div');
		bar.className = 'c6bar';
		const ttl = document.createElement('span');
		ttl.className = 'c6ttl';
		const close = document.createElement('button');
		close.className = 'c6close';
		close.type = 'button';
		close.title = 'xdg_toplevel.close';
		close.textContent = '\u00d7';
		bar.appendChild(ttl);
		bar.appendChild(close);
		const canvas = document.createElement('canvas');
		canvas.width = w.cw;
		canvas.height = w.ch;
		canvas.tabIndex = 0;
		el.appendChild(bar);
		el.appendChild(canvas);
		const placed = guiPlace(message.x || 0, message.y || 0, w.cw, w.ch + GUI_BAR_H,
			window.innerWidth, window.innerHeight);
		w.x = placed.x;
		w.y = placed.y;
		el.style.left = w.x + 'px';
		el.style.top = w.y + 'px';
		w.el = el;
		w.bar = bar;
		w.ttl = ttl;
		w.close = close;
		w.canvas = canvas;
		/* The blit target.  guiBlitWindow() refuses a window without a
		 * context (that guard is what keeps a page without 2D support from
		 * throwing on every animation frame), so the context has to exist
		 * from the moment the canvas does: without this line every frame the
		 * Worker publishes is taken and dropped, and a mapped window stays
		 * blank forever.  A resize keeps the same context object; only the
		 * backing store is reallocated. */
		w.ctx = canvas.getContext('2d');
		guiBindWindow(w);
		guiTitle(w);
		guiResizeCanvas(w, w.cw, w.ch);
		guiRoot.appendChild(el);
		guiWins.set(w.id, w);
		return w;
	}

	function guiTitle(w) {
		if (w.ttl) w.ttl.textContent = w.title || w.appId || ('window ' + w.id);
	}

	/* An ImageData over the window's own staging array: putImageData reads the
	 * live contents, so one allocation per resize covers every frame. */
	function guiImageData(w) {
		try {
			return new ImageData(w.stage, w.cw, w.ch);
		} catch (err) {
			note('gui: ImageData refused: ' + String((err && err.message) || err));
			return null;
		}
	}

	function guiResizeCanvas(w, width, height) {
		if (!(width > 0) || !(height > 0) || !guiGeom) return;
		if (w.cw === width && w.ch === height && w.img) return;
		w.cw = Math.max(1, Math.min(width, guiGeom.maxWidth));
		w.ch = Math.max(1, Math.min(height, guiGeom.maxHeight));
		if (w.canvas) {
			w.canvas.width = w.cw;
			w.canvas.height = w.ch;
		}
		if (w.el) w.el.style.width = w.cw + 'px';
		w.stage = new Uint8ClampedArray(w.cw * w.ch * 4);
		w.img = guiImageData(w);
	}

	/* page -> worker: encode into the ring and post the wake-up.  A full ring
	 * sends the event itself instead (the Worker routes it directly), so a
	 * pointer storm degrades to an extra message, never a lost click. */
	function guiSend(win, kind, a, b, c, d) {
		if (!guiViews || !(win >= 0)) return false;
		const ev = { kind, win: win | 0, a: a | 0, b: b | 0, c: c | 0, d: d | 0 };
		const pushed = encodeInput(guiViews, ev);
		if (worker) worker.postMessage(pushed ? { type: 'gui-input' } : { type: 'gui-input', ev });
		return true;
	}

	function guiSetFocus(w, viaClick) {
		for (const other of guiWins.values()) {
			const on = other === w;
			if (other.focused !== on) {
				other.focused = on;
				if (other.el) other.el.dataset.focus = on ? '1' : '0';
			}
		}
		if (w && viaClick) guiSend(w.id, GUI_INPUT.FOCUS, 0);
		if (w && w.canvas && typeof w.canvas.focus === 'function') {
			try { w.canvas.focus({ preventScroll: true }); } catch { /* older engines */ }
		}
	}

	/* The window's DOM bindings: click focuses and presses, move reports
	 * window-local pixels, keys map to evdev codes, the bar drags (page-side
	 * only: the app never learns where its window sits), and the × button asks
	 * the Worker for xdg_toplevel.close. */
	function guiBindWindow(w) {
		const local = (event) => guiLocalPoint(event.clientX, event.clientY,
			w.canvas ? w.canvas.getBoundingClientRect() : null, w.cw, w.ch);
		w.el.addEventListener('pointerdown', (event) => {
			if (event.target === w.close) return;
			guiSetFocus(w, true);
			const p = local(event);
			if (event.pointerType === 'mouse') guiSend(w.id, GUI_INPUT.MOTION, p.x, p.y);
			guiSend(w.id, GUI_INPUT.DOWN, guiButton(event.button), p.x, p.y);
			if (typeof w.el.setPointerCapture === 'function' && event.pointerId !== undefined) {
				try { w.el.setPointerCapture(event.pointerId); } catch { /* no pointer */ }
			}
			event.preventDefault();
		});
		w.el.addEventListener('pointermove', (event) => {
			if (w.dragging) return;
			const p = local(event);
			if (p.x < 0 || p.y < 0 || p.x >= w.cw || p.y >= w.ch) return;
			guiSend(w.id, GUI_INPUT.MOTION, p.x, p.y);
		});
		w.el.addEventListener('pointerup', (event) => {
			if (w.dragging) { w.dragging = 0; return; }
			const p = local(event);
			guiSend(w.id, GUI_INPUT.UP, guiButton(event.button), p.x, p.y);
			event.preventDefault();
		});
		w.el.addEventListener('pointercancel', () => {
			w.dragging = 0;
			guiSend(w.id, GUI_INPUT.UP, guiButton(0), 0, 0);
		});
		w.bar.addEventListener('pointerdown', (event) => {
			if (event.target === w.close) return;
			w.dragging = 1;
			w.dragDx = event.clientX - w.x;
			w.dragDy = event.clientY - w.y;
			if (typeof w.bar.setPointerCapture === 'function' && event.pointerId !== undefined) {
				try { w.bar.setPointerCapture(event.pointerId); } catch { /* no pointer */ }
			}
			guiSetFocus(w, true);
			event.preventDefault();
		});
		w.bar.addEventListener('pointermove', (event) => {
			if (!w.dragging) return;
			const at = guiPlace(event.clientX - (w.dragDx || 0),
				event.clientY - (w.dragDy || 0), w.cw, w.ch + GUI_BAR_H,
				window.innerWidth, window.innerHeight);
			w.x = at.x;
			w.y = at.y;
			w.el.style.left = w.x + 'px';
			w.el.style.top = w.y + 'px';
		});
		w.bar.addEventListener('pointerup', () => { w.dragging = 0; });
		w.close.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			guiSend(w.id, GUI_INPUT.CLOSE, 0);
		});
		/* Keys: the canvas is the focus target, so a keystroke goes to the app
		 * and not to the terminal.  Unmapped codes (a lone Shift) are dropped
		 * rather than guessed. */
		const key = (event, state) => {
			const code = guiKeycode(event.code);
			event.preventDefault();
			if (!code) return;
			guiSend(w.id, GUI_INPUT.KEY, code, state);
		};
		w.canvas.addEventListener('keydown', (event) => key(event, 1));
		w.canvas.addEventListener('keyup', (event) => key(event, 0));
	}

	/* worker -> page pixels: take the newest published frame of the slot and
	 * blit it.  takeFrame already skips intermediates, so a rAF that ran late
	 * still shows the current image instead of a queue of stale ones. */
	function guiBlitWindow(w) {
		if (!guiViews || !w || !w.ctx || !w.img) return false;
		const fr = takeFrame(guiViews.slots[w.slot]);
		if (!fr) return false;
		if (fr.width !== w.cw || fr.height !== w.ch) guiResizeCanvas(w, fr.width, fr.height);
		if (!w.img) return false;
		const n = fr.width * fr.height * 4;
		if (!(n > 0) || n > w.stage.length) return false;
		w.stage.set(fr.pixels.subarray(0, n));
		w.ctx.putImageData(w.img, 0, 0);
		w.seq = fr.seq;
		w.frames = (w.frames || 0) + 1;
		return true;
	}

	function guiBlitAll() {
		let painted = 0;
		for (const w of guiWins.values()) {
			if (guiBlitWindow(w)) painted += 1;
		}
		return painted;
	}

	/* The blit runs on animation frames, and only while windows exist: nothing
	 * polls the shared buffer when the GUI is idle. */
	function guiLoop() {
		guiRaf = 0;
		if (!guiViews || guiWins.size === 0) return;
		guiBlitAll();
		guiRaf = requestAnimationFrame(guiLoop);
	}

	function guiKick() {
		if (!guiViews || guiWins.size === 0 || guiRaf) return;
		guiRaf = requestAnimationFrame(guiLoop);
	}

	/* The window metadata messages the Worker posts: map/focus/title/resize/
	 * close/unmap.  A message for a window the page never saw is ignored except
	 * for `map`, which creates it. */
	function guiWindowMessage(message) {
		const id = message.win | 0;
		const op = String(message.op || '');
		const w = guiWins.get(id);
		if (op === 'unmap') { guiDestroyWindow(id); return; }
		if (!w) {
			if (op !== 'map') return;
			const made = guiCreateWindow(message);
			if (made) guiSetFocus(made, false);
			guiKick();
			return;
		}
		if (message.title !== undefined && message.title !== w.title) {
			w.title = String(message.title || '');
			guiTitle(w);
		}
		if (message.appId !== undefined && message.appId !== w.appId) {
			w.appId = String(message.appId || '');
			guiTitle(w);
		}
		if (op === 'resize' && message.width > 0 && message.height > 0) {
			guiResizeCanvas(w, message.width, message.height);
		}
		if (op === 'close') w.closeRequested = true;
		if (op === 'focus') guiSetFocus(w, false);
		else if (message.focused) guiSetFocus(w, false);
		guiKick();
	}

	function startWorker() {
		const sab = createTtySab();
		/* The GUI transport (a second, independent SAB) is allocated per boot:
		 * the Worker writes pixels into it and the page blits them.  A page that
		 * did not ask for a GUI, or cannot allocate one, simply sends no
		 * `guiSab` and the Worker keeps the terminal-only boot path. */
		const guiTransport = guiCreateTransport();
		/* A new boot has no prompt: close the input gate again and re-arm the
		 * one loading-screen `^C` notice.  Without this the gate stayed open
		 * across a restart (it is the same page, only the guest is new), so a
		 * `^C` pressed during the next boot queued in the ring with a
		 * legitimately frozen worker heartbeat — and checkLiveness() read that
		 * as "undeliverable interrupt" and restarted the boot. */
		bootDone = false;
		loadInterruptNoticed = false;
		status.loadInterrupt = null;
		/* The host-directory channel SAB outlives a Worker reboot: the page
		 * keeps granting/holding the directory, only the guest VFS is rebuilt. */
		const channel = ensureHostChannel();
		const views = attachTtyViews(sab);
		ctrl = views.ctrl;
		inRing = views.input;
		outRing = views.output;
		Atomics.store(ctrl, I.COLS, status.cols);
		Atomics.store(ctrl, I.ROWS, status.rows);

		hostLine(`booting c6os wasm kernel + ${PAGE.guestLabel || 'x64lang Alpine BusyBox guest'}…` +
			(pendingImage
				? ` from firmware ${pendingImage.name}`
				: (DEFAULT_FIRMWARE ? ` from the default container ${DEFAULT_FIRMWARE.name}` : '')) +
			(guestSource.kind === 'default'
				? ''
				: `; guest ${guestSource.kind} ${guestSource.label}`));
		/* The supervisor's SAB is the one this boot will use: it must be told
		 * before the guest starts, or its first samples describe the old one. */
		startSupervisor(sab);
		worker = createGuestLink();
		status.worker = true;
		supState();
		/* Which image this boot uses, and which guest bytes ride along with it:
		 *   pendingImage   bytes the page already has (HUD upload, OPFS cache,
		 *                  `?firmware=`): sent as `imageFirmwareBytes`;
		 *   DEFAULT_FIRMWARE  the bundled /2 container, downloaded by the
		 *                  Worker under its own measured phase;
		 *   neither        the /1 `image/manifest.json` + `image/image.bin`
		 *                  pair (a page configured without `firmwareUrl`).
		 * A `/2` container carries the image's own lifted `/bin/busybox`, so
		 * unless the user chose a guest wasm explicitly (`?guest=` / upload)
		 * the Worker takes the guest from the container and no separate
		 * `busybox-sh-uya.wasm` is fetched at all. */
		const guestOverridden = guestSource.kind === 'query' || guestSource.kind === 'upload';
		/* A container boot takes the guest from the container, so `guestUrl` is
		 * not sent (an overridden guest is the user's explicit choice and must
		 * still be).  What IS still sent for a container boot is the legacy URL
		 * as `guestFallbackUrl`: the Worker reaches for it only if the chosen
		 * container turns out to carry no module table (`/1`), which is the one
		 * case where nothing else can supply the guest. */
		const guestChannel = guestOverridden || !CONTAINER_BOOT;
		const defaultImage = !pendingImage && DEFAULT_FIRMWARE ? DEFAULT_FIRMWARE : null;
		const startMessage = {
			type: 'start',
			sab,
			ctrlInts: TTY_LAYOUT.ctrlInts,
			cols: status.cols,
			rows: status.rows,
			debug: DEBUG,
			requireSoftMmu: PAGE.requireSoftMmu === true,
			/* `?term=<name>` is the one knob for the guest's TERM: the Worker
			 * defaults to the browser terminal's own value (xterm-256color) and
			 * only a shape-checked name gets through (see web/worker.js).  A
			 * test harness posts the same field directly. */
			term: query.get('term') || null,
			relayUrl: window.__C6OS_PAGE && window.__C6OS_PAGE.relayUrl,
			c6osUrl: LOAD_URLS.kernel,
			/* The guest this tab resolved: a blob: URL of the validated
			 * `?guest=`/uploaded bytes (see prepareGuestSource), or the bundled
			 * URL of a `/1` page.  A container boot sends null: its own
			 * `kind:"image"` row IS the guest, which is why the boot plan shows
			 * that row as `carried` instead of downloading 11 MB.  A `/1`
			 * container (no module table) gets the legacy URL back through
			 * `guestFallbackUrl` below. */
			guestUrl: guestChannel ? guestSource.url : null,
			guestFromFirmware: !guestOverridden,
			guestFallbackUrl: guestChannel ? null : LOAD_URLS.guest,
			/* The legacy out-of-band agent module.  `AGENT_URLS` is null for
			 * every container boot -- the agent is the container's
			 * `kind:"program"` row -- so both fields are null and the Worker
			 * never fetches (or inflates) 15.7 MB of bytes it already has. */
			agentUrl: AGENT_URLS && !AGENT_URLS.gzip ? AGENT_URLS.url : null,
			agentGzUrl: AGENT_URLS && AGENT_URLS.gzip ? AGENT_URLS.url : null,
			imageManifestUrl: LOAD_URLS.manifest,
			imageBlobUrl: LOAD_URLS.image,
			/* The published rootfs comes from the VERSION MANIFEST, resolved by
			 * the Worker in web/rootfs-cache.mjs: fetch the manifest, compare its
			 * `version` with the OPFS row, and only download the asset when the
			 * version moved.  `firmwareUrl` below then stays the dev/fallback URL
			 * (a working tree that has the container but no release), which the
			 * Worker uses only when the manifest cannot be read at all. */
			rootfsVersionUrl: defaultImage ? defaultImage.manifestUrl : null,
			rootfsSlot: String(PAGE.rootfsSlot || 'default'),
			/* Only when the page has no container bytes of its own: the Worker
			 * then downloads exactly this URL (measured, retryable). */
			firmwareUrl: defaultImage ? defaultImage.url : null,
			firmwareName: defaultImage ? defaultImage.name : null,
			imageSource: pendingImage
				? (pendingImage.source || 'upload')
				: (defaultImage ? 'default' : 'manifest'),
			hostSab: channel.sab,
			hostPayloadBytes: channel.payloadBytes,
			hostTimeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
			/* Loading progress: `progress:false` (?noprogress=1) keeps the boot
			 * path identical and only silences the per-chunk samples;
			 * `failFirst` is the test-only one-shot 404 injection. */
			progress: PROGRESS,
			failFirst: FAIL_FIRST,
		};
		if (guiTransport) {
			/* Milestone W3: the page GUI.  The buffer is shared, not copied;
			 * `guiWidth`/`guiHeight` are the server size the Worker configures,
			 * i.e. what xdg_surface.configure offers an app. */
			startMessage.guiSab = guiTransport.sab;
			startMessage.guiWidth = guiTransport.geom.maxWidth;
			startMessage.guiHeight = guiTransport.geom.maxHeight;
			/* Milestone W4: the demo programs.  `?wlDemo=<url>` (or
			 * __C6OS_PAGE.wlDemo) names a same-origin .wasm/.wasm.gz the Worker
			 * installs into THIS boot's execve module store as /usr/bin/wl-demo,
			 * so the shell can run a GUI program without rebuilding the pinned
			 * container (web/image-firmware.mjs installExtraProgram, the
			 * module-store route of docs/wasm-gui-w4-lift-findings.md §6).
			 * With the parameter absent the start message is exactly what it
			 * was, so every tty-only boot is byte-identical.
			 *
			 * `wl-demo` also ships INSIDE the container now (a kind:"program"
			 * row of image-uya.c6img.gz), so `?wlDemo=` is the override route.
			 * `?wlInputDemo=` is the same route for the interactive client
			 * (tests/linux/wl_input_demo.c, `make wl-input-demo`), which is NOT
			 * in the container: the chromium suite installs it here so it can
			 * prove an app actually consumes pointer events.  Nothing is probed
			 * and nothing is defaulted — a URL comes from the query (or
			 * __C6OS_PAGE) or the program is simply not installed. */
			const extraPrograms = [];
			for (const prog of DEMO_PROGRAMS) {
				const url = query.get(prog.param) || PAGE[prog.param] || '';
				if (!url) continue;
				const guestPath = demoGuestPath(prog);
				extraPrograms.push({
					path: guestPath,
					url: new URL(url, location.href).href,
					argv: [guestPath.slice(guestPath.lastIndexOf('/') + 1)],
				});
			}
			if (extraPrograms.length) startMessage.extraPrograms = extraPrograms;
		}
		if (pendingImage) {
			/* The DECOMPRESSED container, flagged as such: the Worker uses it
			 * as-is (firmwareStartBytes still sniffs gzip as a safety net), so a
			 * restart after an upload or a page reload never inflates again.
			 * Slice first so transferring cannot detach a caller's buffer
			 * passed to __C6OS.upload() or the cached copy. */
			const copy = pendingImage.container.slice();
			startMessage.imageFirmware = pendingImage.name;
			startMessage.imageFirmwareBytes = copy.buffer;
			startMessage.imageFirmwareIsContainer = true;
			worker.postMessage(startMessage, [copy.buffer]);
		} else {
			worker.postMessage(startMessage);
		}
		setState('STARTING');
		/* The pump is the Worker's `tty-out` message (see pumpNow).  This
		 * interval is only a backstop for the cases a message cannot cover:
		 * the very first bytes of a boot that happened before the page
		 * installed onmessage (impossible in practice: the handler exists
		 * before startWorker), a queued-input flush, and the liveness
		 * watchdog.  200 ms polling costs ~0.05 % of a core and, unlike the
		 * old 8 ms drain, it is not the thing that keeps the terminal alive:
		 * a hidden tab may throttle it to 1/min with no user-visible effect. */
		/* The same backstop is the supervisor's page heartbeat: if it stops,
		 * this thread has not run, and only another thread can say so. */
		drainTimer = setInterval(() => { supBeat(); pumpNow('tick'); }, 200);
		flushTimer = 0;
		/* Re-attach a page-granted host directory to the fresh Worker: the SAB,
		 * the granted handle and the executor survive a firmware-upload reboot
		 * (and a re-load, see restoreHostDir); the Worker's VFS does not. */
		if (hostMount) {
			void hostMount.executor.backend.flushAll().catch(() => {});
			/* The new Worker mounts it again from the SAB command; the old one
			 * is already gone, so this only re-attaches the guest side. */
			void hostMountAttach();
		}
		note(`worker started; SAB ${TTY_LAYOUT.sabBytes} B; ${status.cols}x${status.rows}` +
			(pendingImage
				? '; firmware ' + pendingImage.name
				: (DEFAULT_FIRMWARE ? '; default container ' + DEFAULT_FIRMWARE.name : '')) +
			(guestSource.kind === 'default' ? '' : '; guest ' + guestSource.kind + ' ' + guestSource.label) +
			(hostMount ? `; host ${hostMount.point} <- ${hostMount.name || '(unnamed)'}` : ''));
	}

	/* ---- manual firmware upload ------------------------------------------ */
	/* The page is a transport: it reads the picked file, inflates/validates it
	 * with the shared container parser (so a bad file is rejected while the old
	 * guest still runs), then restarts the Worker with those bytes.  Nothing is
	 * uploaded to a server and the page gains no command path: the new image is
	 * untrusted content that boots inside the same wasm guest. */

	async function readUploadBytes(input) {
		if (input === null || input === undefined) throw new Error('no file selected');
		if (typeof input.arrayBuffer === 'function') {
			return new Uint8Array(await input.arrayBuffer());
		}
		if (input instanceof ArrayBuffer) return new Uint8Array(input);
		if (ArrayBuffer.isView(input)) {
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		}
		throw new Error('upload expects a File/Blob, ArrayBuffer or Uint8Array');
	}

	async function inflateFirmware(bytes) {
		const gzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
		if (!gzip) return { container: bytes, encoding: 'raw' };
		if (typeof DecompressionStream !== 'function') {
			throw new Error('this browser cannot inflate gzip (no DecompressionStream)');
		}
		const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
		let container;
		try {
			container = new Uint8Array(await new Response(stream).arrayBuffer());
		} catch (err) {
			/* Chrome reports a corrupt stream as a bare "Failed to fetch"; say
			 * what actually failed so the #err box is actionable. */
			throw new Error('gzip inflate failed: ' + String((err && err.message) || err));
		}
		return { container, encoding: 'gzip' };
	}

	/* ---- user-supplied guest wasm and firmware ---------------------------- */
	/* The page is the only side that can fetch a `?guest=`/`?firmware=` URL or
	 * read a picked file, so it does the reading and the validating here and
	 * then hands the Worker the *same* fields it already understood:
	 *   guest    -> `startMessage.guestUrl` (a blob: URL of validated bytes)
	 *   firmware -> `startMessage.imageFirmwareBytes` (the decompressed
	 *               container, exactly like the HUD image upload)
	 * Nothing in the Worker or the adapter changes, and a rejection never
	 * terminates the guest that is already running. */

	/* Best-effort SHA-256 of the bytes we are about to boot.  It is evidence
	 * ("this is not the bundled e2edd99d…"), so it is reported when the
	 * platform allows it and left empty when it does not (crypto.subtle needs
	 * a secure context; a page served over plain http on a LAN address has
	 * none, and that must not break the boot). */
	async function sha256Hex(bytes) {
		try {
			const subtle = typeof crypto !== 'undefined' ? crypto.subtle : null;
			if (!subtle || typeof subtle.digest !== 'function') return '';
			const digest = await subtle.digest('SHA-256', bytes);
			return Array.from(new Uint8Array(digest))
				.map((b) => b.toString(16).padStart(2, '0')).join('');
		} catch {
			return '';
		}
	}

	/* Fetch one override URL through the streaming fetch, so its bytes appear
	 * in the loading overlay under the asset it replaces (an 11 MB guest or an
	 * 8 MB firmware is exactly what that row is for). */
	async function fetchOverrideBytes(url, id, label) {
		const absolute = new URL(url, document.baseURI).href;
		const result = await streamFetchBytes(absolute, {
			onProgress: (sample) => {
				if (loadUi) loadUi.asset({ id, label, ...sample });
			},
		});
		if (loadUi) {
			loadUi.asset({
				id, label, url: absolute, loaded: result.bytes.byteLength,
				total: result.total, measured: result.measured, done: true,
				ms: result.ms, rate: result.rate, status: result.status,
			});
		}
		return { url: absolute, bytes: result.bytes };
	}

	/* Resolve which guest the next boot uses.  Priority and rejection codes
	 * come from load-progress.mjs (chooseBootSource); this function only does
	 * the I/O and the "never leave the page without a bootable guest"
	 * fallback.  Idempotent: a prepared override is reused by every restart. */
	async function prepareGuestSource() {
		const plan = chooseBootSource({
			/* An explicit upload in this tab supersedes `?guest=` (page.js
			 * clears bootQuery.guest when the user picks a file), so the
			 * priority order below is still the only decision table. */
			query: uploadedGuest ? null : bootQuery.guest,
			upload: uploadedGuest,
			fallback: DEFAULT_GUEST,
			what: 'guest',
		});
		const rejected = plan.error
			? {
				source: plan.error.source,
				code: plan.error.code,
				message: plan.error.message,
				label: plan.kind === 'default' ? '' : plan.label,
			}
			: null;
		const useDefault = (error) => {
			guestSource = {
				kind: 'default', url: DEFAULT_GUEST.url, label: DEFAULT_GUEST.label,
				source: '', bytes: 0, sha256: '', validated: false, error: error || null,
			};
			if (error) {
				note('guest override rejected (' + error.source + '): ' +
					error.code + ': ' + error.message);
				renderHud();
			}
			return guestSource;
		};
		if (plan.kind === 'default') return useDefault(rejected);
		let bytes = null;
		let sourceUrl = plan.url;
		let label = plan.label;
		if (plan.kind === 'upload') {
			bytes = uploadedGuest.bytes;
			label = uploadedGuest.label;
			sourceUrl = label;
		} else {
			const absolute = new URL(plan.url, document.baseURI).href;
			if (!queryGuest || queryGuest.url !== absolute) {
				queryGuest = { url: absolute, bytes: null, sha256: '', error: null };
			}
			if (!queryGuest.bytes && !queryGuest.error) {
				const warning = guestWasmNameWarning(absolute);
				if (warning) note('?guest= ' + warning);
				try {
					const fetched = await fetchOverrideBytes(absolute, 'guest',
						'客户机 (busybox wasm, ?guest=)');
					queryGuest.bytes = fetched.bytes;
				} catch (err) {
					queryGuest.error = {
						source: 'query',
						code: err && err.code ? err.code : 'EFETCH',
						message: String((err && err.message) || err),
						label: absolute,
					};
				}
			}
			if (queryGuest.error) return useDefault(queryGuest.error);
			bytes = queryGuest.bytes;
			sourceUrl = absolute;
		}
		/* The gate the Worker would hit at WebAssembly.compile(), run before
		 * the running guest is touched: magic + version + validate(). */
		const check = validateGuestWasm(bytes);
		if (!check.ok) {
			return useDefault({
				source: plan.kind, code: check.code, message: check.message, label,
			});
		}
		/* Hand the *validated* bytes to the Worker as a blob: URL.  Its own
		 * `fetch(guestUrl) -> WebAssembly.compile -> createRuntime({guestWasm})`
		 * path stays the single loader, and an 11 MB override crosses the
		 * network once (the page fetched it), not twice. */
		for (const old of guestBlobUrls) {
			try { URL.revokeObjectURL(old); } catch { /* already gone */ }
		}
		guestBlobUrls = [];
		let url = sourceUrl;
		try {
			const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));
			guestBlobUrls.push(blobUrl);
			url = blobUrl;
		} catch (err) {
			/* No Blob/URL support: fall back to the original URL, which the
			 * Worker can fetch itself (the bytes were still validated here). */
			note('guest override: blob URL unavailable (' +
				String((err && err.message) || err) + '); handing the Worker ' + sourceUrl);
		}
		const sha256 = plan.kind === 'upload'
			? await sha256Hex(bytes)
			: (queryGuest && queryGuest.sha256 ? queryGuest.sha256 : await sha256Hex(bytes));
		if (queryGuest && !queryGuest.sha256) queryGuest.sha256 = sha256;
		status.guestSourceError = null;
		guestRetryCount = 0;
		guestSource = {
			kind: plan.kind,
			url,
			label,
			source: sourceUrl,
			bytes: bytes.byteLength,
			sha256,
			validated: check.validated,
			error: rejected,
		};
		note('guest source: ' + plan.kind + ' ' + sourceUrl + ' (' + bytes.byteLength + ' B' +
			(sha256 ? ', sha256 ' + sha256 : '') + ')');
		renderHud();
		return guestSource;
	}

	/* `?firmware=<name>.c6img.gz`: fetch, inflate, parse -- the same three
	 * steps the HUD image upload takes, so a `/2` firmware's installed modules
	 * reach the Worker's module store the same way an uploaded one does.
	 * Returns true when pendingImage was set (the cache is then skipped: an
	 * explicit ?firmware= wins over a previously uploaded image). */
	async function prepareFirmwareOverride() {
		const plan = chooseBootSource({
			query: bootQuery.firmware,
			upload: null,
			fallback: { url: LOAD_URLS.manifest, label: 'image/manifest.json + image/image.bin' },
			what: 'firmware',
		});
		if (plan.kind !== 'query') {
			if (plan.error) {
				status.uploadError = plan.error.code + ': ' + plan.error.message;
				note('firmware override rejected: ' + plan.error.code + ': ' + plan.error.message);
			}
			return false;
		}
		const warning = firmwareNameWarning(plan.label);
		if (warning) note('?firmware= ' + warning);
		status.stage = 'firmware';
		try {
			const fetched = await fetchOverrideBytes(plan.url, 'image',
				'镜像 (firmware, ?firmware=)');
			const label = String(plan.label || 'override.c6img.gz');
			const { container, encoding } = await inflateFirmware(fetched.bytes);
			/* Throws FirmwareError (stable `code`) on a truncated/garbage
			 * container; nothing has been stopped at this point. */
			const parsed = parseFirmwareContainerAny(container);
			const entries = parsed.meta.entries;
			const blobBytes = parsed.meta.blobBytes;
			const modules = Array.isArray(parsed.manifest.modules)
				? parsed.manifest.modules.length
				: 0;
			pendingImage = {
				name: label,
				sourceBytes: fetched.bytes,
				container,
				encoding,
				entries,
				blobBytes,
				/* Not written to the OPFS image cache: a URL parameter is not a
				 * durable choice, and a reload without it must go back to the
				 * bundled image. */
				source: 'query',
			};
			status.upload = {
				name: label,
				bytes: fetched.bytes.byteLength,
				encoding,
				entries,
				blobBytes,
				modules,
				source: 'query',
				cache: 'not cached',
			};
			/* Clear a previous rejection: the override really is in effect. */
			status.uploadError = null;
			note('firmware override: ' + plan.url + ' (' + encoding + ', ' + entries +
				' entries, ' + blobBytes + ' B blob, ' + modules + ' installed modules)');
			renderHud();
			return true;
		} catch (err) {
			/* A rejected firmware is not fatal: the caller falls through to the
			 * cached/default image and the HUD says why. */
			const detail = err && err.code
				? err.code + ': ' + err.message
				: String((err && err.message) || err);
			status.uploadError = detail;
			note('firmware override refused: ' + detail);
			renderHud();
			return false;
		}
	}

	/* Boot a guest wasm the user picked/dropped.  The bytes are validated
	 * BEFORE the running guest is replaced, so a wrong file leaves the current
	 * shell exactly as it was and says why. */
	async function applyGuestUpload(input, name) {
		if (!pageReady) {
			const error = {
				source: 'upload', code: 'ENOTREADY',
				message: 'the page has not booted a guest yet', label: String(name || ''),
			};
			status.guestSourceError = error;
			renderHud();
			return { ok: false, bytes: 0, error: error.message };
		}
		if (uploadBusy) {
			return { ok: false, bytes: 0, error: 'an upload is already in progress' };
		}
		uploadBusy = true;
		const prevStage = status.stage;
		status.stage = 'guest-upload';
		renderHud();
		try {
			const bytes = await readUploadBytes(input);
			const label = String(name || (input && input.name) || 'guest.wasm');
			if (bytes.byteLength === 0) throw new Error('the selected guest wasm is empty');
			if (bytes.byteLength > MAX_UPLOAD_BYTES) {
				throw new Error('the selected guest wasm is ' + bytes.byteLength +
					' B; the limit is ' + MAX_UPLOAD_BYTES + ' B (256 MiB)');
			}
			const check = validateGuestWasm(bytes);
			if (!check.ok) {
				status.guestSourceError = {
					source: 'upload', code: check.code, message: check.message, label,
				};
				note('guest upload refused (' + label + '): ' + check.code + ': ' + check.message);
				status.stage = prevStage;
				renderHud();
				return { ok: false, bytes: bytes.byteLength, error: check.code + ': ' + check.message };
			}
			const warning = guestWasmNameWarning(label);
			if (warning) note('guest upload: ' + warning);
			/* Valid: from here on the current guest is replaced.  Stop first,
			 * then swap the source, then start -- so prepareGuestSource() can
			 * revoke the old blob: URL without a live Worker fetching it. */
			stopWorker();
			uploadedGuest = { bytes, label };
			bootQuery.guest = null;
			await prepareGuestSource();
			status.guestSourceError = null;
			startWorker();
			return {
				ok: true,
				bytes: bytes.byteLength,
				label,
				kind: guestSource.kind,
				sha256: guestSource.sha256,
			};
		} catch (err) {
			status.stage = prevStage;
			const detail = String((err && err.message) || err);
			status.guestSourceError = {
				source: 'upload', code: (err && err.code) || 'EUPLOAD', message: detail, label: String(name || ''),
			};
			note('guest upload failed: ' + detail);
			return { ok: false, bytes: 0, error: detail };
		} finally {
			uploadBusy = false;
			renderHud();
		}
	}

	/* One drop zone for both artifacts: the file name (and, when the name is
	 * useless, the first four bytes) decides whether a drop is a guest wasm or
	 * a firmware container.  Neither path runs before the page is ready. */
	async function routeDroppedFile(file) {
		if (!file) return { ok: false, error: 'nothing was dropped' };
		const name = String(file.name || '');
		const lower = name.toLowerCase();
		if (lower.endsWith('.wasm')) return applyGuestUpload(file, name);
		if (lower.endsWith('.c6img') || lower.endsWith('.c6img.gz') || lower.endsWith('.gz')) {
			return applyUpload(file, name);
		}
		let head = new Uint8Array(0);
		try {
			head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
		} catch { /* an unreadable file falls through to the refusal below */ }
		if (head.length === 4 && head[0] === 0x00 && head[1] === 0x61 &&
			head[2] === 0x73 && head[3] === 0x6d) {
			return applyGuestUpload(file, name);
		}
		if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
			return applyUpload(file, name);
		}
		const detail = 'dropped "' + (name || '(unnamed)') +
			'": neither a wasm module (\\0asm) nor a gzip firmware (.c6img.gz)';
		/* Not a firmware error (#upload-status) and not a guest-source error
		 * either: nothing was booted, and the running guest is untouched.  The
		 * #err box says what a dropped file has to be. */
		status.guestSourceError = { source: 'drop', code: 'EUNKNOWN', message: detail, label: name };
		showErr('dropped file rejected: ' + detail);
		renderHud();
		return { ok: false, error: detail };
	}

	function wireDropTarget() {
		const hasFiles = (event) => !!(event.dataTransfer &&
			Array.from(event.dataTransfer.types || []).includes('Files'));
		const highlight = (on) => {
			if (!termEl) return;
			termEl.classList.toggle('drop-target', on);
		};
		document.addEventListener('dragover', (event) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			highlight(true);
		});
		document.addEventListener('dragleave', (event) => {
			if (event.relatedTarget === null) highlight(false);
		});
		document.addEventListener('drop', (event) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			highlight(false);
			const file = event.dataTransfer.files && event.dataTransfer.files[0];
			void routeDroppedFile(file);
		});
	}

	/* Persist the decompressed container in OPFS for the next page load.  This
	 * runs in the background after the boot message is already queued and never
	 * rejects: OPFS missing/full only means "not cached", i.e. the previous
	 * in-memory behaviour where a reload re-downloads the default image. */
	function rememberImage(upload, image) {
		const cache = getImageCache();
		if (!cache) {
			upload.cache = 'not cached';
			return;
		}
		void cache.put({
			name: image.name,
			sourceBytes: image.sourceBytes,
			container: image.container,
			encoding: image.encoding,
			entries: image.entries,
			blobBytes: image.blobBytes,
		}).then((row) => {
			upload.cache = row ? 'cached' : 'not cached';
			note(row
				? 'firmware cached in OPFS; restarts and reloads reuse it without inflating'
				: 'image cache unavailable (OPFS missing or full); this upload will not survive a reload');
			renderHud();
		}).catch(() => {
			upload.cache = 'not cached';
			renderHud();
		});
	}

	async function applyUpload(input, name) {
		if (!pageReady) {
			failUpload('the page has not booted a guest yet');
			return { ok: false, bytes: 0, error: status.uploadError };
		}
		if (uploadBusy) {
			return { ok: false, bytes: 0, error: 'an image upload is already in progress' };
		}
		uploadBusy = true;
		const prevStage = status.stage;
		status.stage = 'upload';
		status.uploadError = null;
		renderHud();
		try {
			const bytes = await readUploadBytes(input);
			const label = String(name || (input && input.name) || 'image.c6img.gz');
			if (bytes.byteLength === 0) throw new Error('the selected file is empty');
			if (bytes.byteLength > MAX_UPLOAD_BYTES) {
				throw new Error('the selected file is ' + bytes.byteLength + ' B; the limit is ' +
					MAX_UPLOAD_BYTES + ' B (256 MiB)');
			}
			if (!pageReady) throw new Error('the page has not booted a guest yet');
			const { container, encoding } = await inflateFirmware(bytes);
			/* Throws FirmwareError (stable `code`) on a truncated/garbage file;
			 * nothing has been terminated at this point. */
			const parsed = parseFirmwareContainerAny(container);
			const entries = parsed.meta.entries;
			const blobBytes = parsed.meta.blobBytes;
			/* A `/2` upload's installed modules are what the adapter's module
			 * store resolves execve/dlopen through: report the count. */
			const modules = Array.isArray(parsed.manifest.modules)
				? parsed.manifest.modules.length
				: 0;
			/* Keep the upload's compressed bytes for the HUD, the decompressed
			 * container for every boot from here on. */
			pendingImage = { name: label, sourceBytes: bytes, container, encoding, entries, blobBytes, source: 'upload' };
			status.upload = {
				name: label,
				bytes: bytes.byteLength,
				encoding,
				entries,
				blobBytes,
				modules,
				source: 'upload',
				cache: 'saving',
			};
			clearErr();
			/* Persist for the next reload without delaying this boot. */
			rememberImage(status.upload, { name: label, sourceBytes: bytes, container, encoding, entries, blobBytes });
			stopWorker();
			startWorker();
			return {
				ok: true,
				bytes: bytes.byteLength,
				name: label,
				encoding,
				entries,
				blobBytes,
			};
		} catch (err) {
			status.stage = prevStage;
			const detail = err && err.code ? err.code + ': ' + err.message : String((err && err.message) || err);
			failUpload(detail);
			return { ok: false, bytes: 0, error: status.uploadError };
		} finally {
			uploadBusy = false;
			renderHud();
		}
	}

	/* Restore the last cached firmware before the first boot.  Without this a
	 * reload has no pendingImage and re-downloads the default image; with a hit
	 * the guest boots from the image the user uploaded, already decompressed.
	 * Absence, a corrupt entry or a missing row are all "boot the default":
	 * this never throws out to the caller. */
	async function restoreCachedImage() {
		const cache = getImageCache();
		if (!cache) return false;
		let hit = null;
		try {
			hit = await cache.last();
		} catch (err) {
			note('image cache lookup failed: ' + String((err && err.message) || err));
			return false;
		}
		if (!hit) return false;
		let parsed;
		try {
			parsed = parseFirmwareContainerAny(hit.container);
		} catch (err) {
			/* `last()` already pruned a missing/length-mismatched file; a
			 * container that is present but does not parse is ignored here and
			 * the default image boots.  Nothing is terminated. */
			note('cached image ignored (' + (err && err.code ? err.code : 'invalid') +
				'); booting the default image');
			return false;
		}
		const entries = parsed.meta.entries;
		const blobBytes = parsed.meta.blobBytes;
		/* A cached `/2` container still carries its installed modules: report
		 * the count so the HUD (and `bootSource()`) say what the module store
		 * will hold, not 0. */
		const modules = Array.isArray(parsed.manifest.modules)
			? parsed.manifest.modules.length
			: 0;
		pendingImage = {
			name: hit.name,
			/* No compressed upload survives in the cache; the container is what
			 * every boot sends.  Kept null so nothing accidentally re-inflates. */
			sourceBytes: null,
			container: hit.container,
			encoding: hit.meta.encoding || 'raw',
			entries,
			blobBytes,
			source: 'cache',
		};
		status.upload = {
			name: hit.name,
			/* Original upload size when the index recorded it. */
			bytes: hit.meta.sourceBytes || hit.container.byteLength,
			encoding: hit.meta.encoding || 'raw',
			entries,
			blobBytes,
			modules,
			source: 'cache',
		};
		note('restored uploaded firmware ' + hit.name + ' from OPFS (no inflate)');
		return true;
	}

	/* ---- host directory mount ("打开本机目录…") ---------------------------- */
	/* The page is the only place that may call showDirectoryPicker() (it needs
	 * a user gesture) and the only place that can `await` a
	 * FileSystemDirectoryHandle.  It keeps the handle and runs the
	 * HostFsExecutor here on the main thread; the guest Worker parks on the
	 * bridge SAB while this side awaits the real File System Access call.  The
	 * guest never sees the handle or a host path: only paths relative to the
	 * granted directory cross the SAB (see hostdir-mount.mjs). */
	let hostMount = null;        // { handle, executor, sab, payloadBytes, point, name, source }
	let lastHostExecutor = null; // kept after unmount so late requests still get an answer

	function hostDirPatch(patch) {
		Object.assign(status.hostDir, patch);
		renderHud();
	}

	/* The page owns the channel SAB for its whole lifetime (it is created
	 * before the Worker starts, so the Worker can attach to it during boot).
	 * Mount/unmount travel through it as commands: a Worker that is running the
	 * guest never sees postMessage, and the reply is written back into the same
	 * SAB by the Worker's tty idle hook. */
	let hostChannel = null;

	function ensureHostChannel() {
		if (!hostChannel) {
			const created = createHostFsSab();
			hostChannel = {
				sab: created.sab,
				ctrl: created.ctrl,
				payload: created.payload,
				payloadBytes: created.payloadBytes,
			};
		}
		return hostChannel;
	}

	/* Ask the guest Worker to mount the granted directory.  Resolves when the
	 * Worker answered through the SAB (or timed out), never earlier: the HUD
	 * only shows "mounted" once the guest really has /host. */
	async function hostMountAttach() {
		if (!hostMount || !worker) return { ok: false, code: 'not-ready', error: 'guest not booted' };
		const channel = ensureHostChannel();
		const mount = hostMount;
		/* The mount table changed: nothing the executor cached about the old
		 * point (or about files another app touched since) may be served. */
		try { mount.executor.backend.refresh(); } catch { /* cache is optional */ }
		const reply = await sendHostCommand(channel,
			{ cmd: 'mount', point: mount.point, name: mount.name },
			{
				timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
				isBusy: () => !!lastHostExecutor && lastHostExecutor.busy === true,
			});
		if (hostMount !== mount) return reply;      // unmounted while we waited
		if (reply && reply.ok) {
			hostDirPatch({
				mounted: true,
				point: reply.point || mount.point,
				name: reply.name || mount.name,
				lastError: null,
				code: null,
				workerMounts: Array.isArray(reply.mounts) ? reply.mounts : [],
			});
			if (hostdirPointInput) hostdirPointInput.value = reply.point || mount.point;
		} else {
			const detail = (reply && reply.error) || 'the guest Worker did not answer';
			hostDirPatch({ mounted: false, lastError: detail, code: (reply && reply.code) || 'error' });
		}
		return reply;
	}

	/* What the Worker says is mounted right now (the honest source after a
	 * failure: a refused remount leaves the old mount in place). */
	async function hostMountQuery() {
		if (!worker) return [];
		const channel = ensureHostChannel();
		const reply = await sendHostCommand(channel, { cmd: 'status' }, {
			timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
			isBusy: () => !!lastHostExecutor && lastHostExecutor.busy === true,
		});
		return Array.isArray(reply && reply.mounts) ? reply.mounts : [];
	}

	/* Syntax/nesting check the page can do without the guest: instant feedback
	 * for a typo before a picker dialog opens.  The Worker re-checks the same
	 * function authoritatively (it also knows the image tree). */
	function hostDirPointCheck(point) {
		const active = (status.hostDir.workerMounts || []).map((m) => m.point);
		const current = hostMount ? [hostMount.point] : [];
		return validateMountPoint(point, { reserved: ['/host', ...current, ...active] });
	}

	async function mountHostDirHandle(handle, { point = '/host', source = 'picker' } = {}) {
		if (!handle || handle.kind !== 'directory') {
			hostDirPatch({ lastError: 'not a directory handle' });
			return { ok: false, code: 'not-directory', error: 'not a directory handle' };
		}
		if (!ctrl || !worker) {
			hostDirPatch({ lastError: 'the guest has not booted yet' });
			hostNotice('host directory: the guest has not booted yet; mount it once the shell appears');
			return { ok: false, code: 'not-ready', error: 'guest not booted' };
		}
		const check = hostDirPointCheck(point);
		if (!check.ok) {
			hostDirPatch({ lastError: check.message, code: check.code });
			hostNotice('host directory: ' + check.message);
			return { ok: false, code: check.code, error: check.message };
		}
		if (hostMount) await unmountHostDir({ silent: true });
		const channel = ensureHostChannel();
		const executor = new HostFsExecutor({
			handle,
			sab: channel.sab,
			payloadBytes: channel.payloadBytes,
			log: (line) => note(line),
		});
		hostMount = {
			handle,
			executor,
			sab: channel.sab,
			payloadBytes: channel.payloadBytes,
			point: check.point,
			name: String(handle.name || ''),
			source,
		};
		lastHostExecutor = executor;
		hostDirPatch({
			name: hostMount.name,
			point: hostMount.point,
			mounted: false,
			lastError: null,
			code: null,
			restorable: true,
		});
		const reply = await hostMountAttach();
		if (reply && reply.ok) {
			await persistHostDir(handle, reply.point || check.point).catch(() => {});
			hostNotice('mounted "' + (hostMount.name || '(unnamed)') + '" at ' + (reply.point || check.point) +
				' - the guest can now read and write it with ls/cat/echo/mkdir');
			return {
				ok: true,
				point: hostMount ? hostMount.point : (reply.point || check.point),
				name: hostMount ? hostMount.name : String(handle.name || ''),
			};
		}
		/* A refused mount leaves the page without a mount (the handle is still
		 * granted, so the user can retry with another point). */
		if (hostMount === null) { /* unmounted while we waited */ }
		return { ok: false, code: (reply && reply.code) || 'error', error: (reply && reply.error) || 'mount failed' };
	}

	/* Move the *already granted* directory to another mount point: no picker
	 * and no permission prompt (the grant is on the handle, not on the path).
	 * The Worker validates against the live mount table and the image, then
	 * unmounts the old point and mounts the new one in a single command, so the
	 * guest never sees both points at once. */
	async function remountHostDir(point) {
		const mount = hostMount;
		if (!mount) {
			const message = 'nothing is mounted yet: open a directory first, then change its mount point';
			hostDirPatch({ lastError: message, code: 'not-mounted' });
			hostNotice('host directory: ' + message);
			return { ok: false, code: 'not-mounted', error: message };
		}
		const check = hostDirPointCheck(point);
		if (!check.ok) {
			hostDirPatch({ lastError: check.message, code: check.code });
			hostNotice('host directory: ' + check.message);
			return { ok: false, code: check.code, error: check.message };
		}
		if (check.point === mount.point) {
			hostDirPatch({ lastError: null, code: null });
			return { ok: true, point: check.point, name: mount.name, unchanged: true };
		}
		const previous = mount.point;
		mount.point = check.point;
		const reply = await hostMountAttach();
		if (reply && reply.ok) {
			await persistHostDir(mount.handle, check.point).catch(() => {});
			hostNotice('host directory "' + (mount.name || '(unnamed)') + '" moved from ' +
				previous + ' to ' + check.point + ' (same directory, no new permission needed)');
			return { ok: true, point: check.point, name: mount.name, from: previous };
		}
		/* The Worker refuses *before* touching the table (validation first), so
		 * the old mount is normally still live: put the page back in sync with
		 * whatever the Worker actually has. */
		mount.point = previous;
		const live = await hostMountQuery().catch(() => null);
		const stillMounted = Array.isArray(live) ? live.length > 0 : true;
		hostDirPatch({
			point: previous,
			mounted: stillMounted,
			workerMounts: Array.isArray(live) ? live : status.hostDir.workerMounts,
			lastError: (reply && reply.error) || 'remount failed',
			code: (reply && reply.code) || 'error',
		});
		return { ok: false, code: (reply && reply.code) || 'error', error: (reply && reply.error) || 'remount failed' };
	}

	async function unmountHostDir({ silent = false } = {}) {
		const mount = hostMount;
		const channel = hostChannel;
		const point = mount ? mount.point : status.hostDir.point;
		hostMount = null;
		if (mount && channel && worker) {
			/* The Worker unmounts from its idle hook, i.e. never while a request
			 * is in flight, so the reply means /host is really gone. */
			await sendHostCommand(channel, { cmd: 'unmount' }, {
				timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
				isBusy: () => !!mount.executor && mount.executor.busy === true,
			}).catch(() => ({ ok: false }));
		}
		if (mount) {
			/* Close replies -EOPNOTSUPP to anything already in flight, and
			 * commits the writers that were still open. */
			try { await mount.executor.close(); } catch { /* ignore */ }
		}
		await forgetHostDir().catch(() => {});
		/* A successful unmount also clears whatever refusal was still on screen
		 * (it described a mount point that no longer exists). */
		hostDirPatch({
			mounted: false, name: '', restorable: false, permission: null,
			workerMounts: [], code: null, lastError: null,
		});
		if (!silent) hostNotice('host directory unmounted; ' + point + ' is gone from the guest');
		return { ok: true };
	}

	async function pickHostDir() {
		if (!fileSystemAccessSupported()) {
			hostDirPatch({ lastError: 'File System Access API unavailable' });
			hostNotice('host directory: this browser has no File System Access API ' +
				'(showDirectoryPicker). Chrome/Edge on desktop can mount a local ' +
				'directory; Firefox and Safari cannot.');
			return { ok: false, error: 'unsupported' };
		}
		if (!ctrl || !worker) {
			hostDirPatch({ lastError: 'the guest has not booted yet' });
			hostNotice('host directory: the guest has not booted yet; try again in a moment');
			return { ok: false, error: 'guest not booted' };
		}
		/* A directory granted earlier can be re-authorized straight from this
		 * click (a user gesture): after a reload the persisted handle reports
		 * 'prompt', and requestPermission() is only allowed here. */
		const wanted = hostdirPointInput ? hostdirPointInput.value : status.hostDir.point;
		const wantedCheck = hostDirPointCheck(wanted);
		if (!wantedCheck.ok) {
			hostDirPatch({ lastError: wantedCheck.message, code: wantedCheck.code });
			hostNotice('host directory: ' + wantedCheck.message);
			return { ok: false, code: wantedCheck.code, error: wantedCheck.message };
		}
		const stored = await loadHostDir();
		if (stored) {
			const state = await hostDirPermission(stored.handle, 'readwrite', { request: true });
			hostDirPatch({ permission: state, name: String(stored.handle.name || ''), point: wantedCheck.point });
			if (state === 'granted') {
				return mountHostDirHandle(stored.handle, { point: wantedCheck.point, source: 'restored' });
			}
		}
		let handle;
		try {
			handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'c6os-host' });
		} catch (err) {
			const errName = (err && err.name) || 'Error';
			if (errName === 'AbortError') {
				hostDirPatch({ lastError: 'cancelled' });
				hostNotice('host directory: cancelled (nothing was mounted)');
				return { ok: false, error: 'cancelled' };
			}
			hostDirPatch({ lastError: errName });
			hostNotice('host directory: could not open the picker (' + errName + ')' +
				(errName === 'SecurityError' ? ' -- the page must be a secure context (https)' : ''));
			return { ok: false, error: errName };
		}
		const permission = await hostDirPermission(handle, 'readwrite', { request: true });
		hostDirPatch({ permission });
		if (permission !== 'granted') {
			hostNotice('host directory: read-write permission was not granted (' + permission + ')');
			return { ok: false, code: 'permission', error: 'permission ' + permission };
		}
		return mountHostDirHandle(handle, { point: wantedCheck.point, source: 'picker' });
	}

	/* After a reload: a persisted handle whose permission is still 'granted'
	 * re-attaches without any gesture; otherwise the button offers the
	 * one-click re-authorization.  Without permission the mount simply does not
	 * appear in the guest. */
	async function restoreHostDir() {
		if (!fileSystemAccessSupported()) return null;
		const saved = await loadHostDir();
		if (!saved) return null;
		const handle = saved.handle;
		const point = saved.point || '/host';
		hostDirPatch({ restorable: true, name: String(handle.name || ''), point });
		if (hostdirPointInput) hostdirPointInput.value = point;
		const state = await hostDirPermission(handle, 'readwrite', { request: false });
		hostDirPatch({ permission: state });
		if (state !== 'granted' || !ctrl || !worker) return { permission: state, name: handle.name, point };
		const result = await mountHostDirHandle(handle, { point, source: 'auto' });
		if (result.ok) {
			hostNotice('re-attached the previously granted directory "' +
				(handle.name || '(unnamed)') + '" at ' + (result.point || point) +
				' (permission remembered by the browser)');
		} else {
			hostNotice('host directory: the saved mount at ' + point + ' could not be re-attached: ' +
				(result.error || 'unknown error'));
		}
		return result;
	}

	function wireHostDirUi() {
		if (hostdirPointInput) {
			hostdirPointInput.value = status.hostDir.point || '/host';
			/* Enter applies: mount when nothing is mounted, otherwise move the
			 * existing mount (the common case while editing the path). */
			hostdirPointInput.addEventListener('keydown', (event) => {
				if (event.key !== 'Enter') return;
				event.preventDefault();
				if (hostMount) void remountHostDir(hostdirPointInput.value);
				else void pickHostDir();
			});
			/* A rejected point explains itself in the status line as soon as it
			 * is typed, without waiting for a button click. */
			hostdirPointInput.addEventListener('input', () => {
				const check = hostDirPointCheck(hostdirPointInput.value);
				hostDirPatch({ lastError: check.ok ? null : check.message, code: check.ok ? null : check.code });
			});
		}
		if (hostdirOpenBtn) {
			hostdirOpenBtn.addEventListener('click', () => { void pickHostDir(); });
		}
		if (hostdirRemountBtn) {
			hostdirRemountBtn.addEventListener('click', () => {
				void remountHostDir(hostdirPointInput ? hostdirPointInput.value : status.hostDir.point);
			});
		}
		if (hostdirUnmountBtn) {
			hostdirUnmountBtn.addEventListener('click', () => { void unmountHostDir(); });
		}
	}

	/* ---- acceptance API --------------------------------------------------- */
	window.__C6OS = {
		termText() {
			return transcript;
		},
		screenText() {
			return screenText();
		},
		type(text) {
			return pushBytes(enc.encode(String(text == null ? '' : text)));
		},
		/* Milestone W3 acceptance surface: the GUI this tab owns.  `windows` is
		 * the page-side window table (one entry per canvas, with the frame
		 * counter the page blitted), `stats` the Worker's counters echoed by the
		 * `gui-status` message, `send(ev)` posts one input event through the
		 * ring (a harness' stand-in for a mouse). */
		gui() {
			return {
				enabled: !!guiViews,
				on: GUI_ON,
				info: guiInfo,
				geom: guiGeom ? {
					slots: guiGeom.slots, frames: guiGeom.frames,
					maxWidth: guiGeom.maxWidth, maxHeight: guiGeom.maxHeight,
					sabBytes: guiGeom.sabBytes,
				} : null,
				windows: [...guiWins.values()].map((w) => ({
					win: w.id, slot: w.slot, title: w.title, appId: w.appId,
					x: w.x, y: w.y, width: w.cw, height: w.ch,
					frames: w.frames || 0, seq: w.seq || 0, focused: !!w.focused,
					closeRequested: !!w.closeRequested,
				})),
				pendingInput: guiViews ? guiPendingInput(guiViews) : 0,
			};
		},
		sendInput(ev) {
			if (!guiViews || !ev) return false;
			const kind = Number(ev.kind) > 0 ? Number(ev.kind) | 0
				: (GUI_INPUT[String(ev.kind || '')] | 0);
			if (!kind) return false;
			const pushed = guiSend(ev.win | 0, kind, ev.a | 0, ev.b | 0, ev.c | 0, ev.d | 0);
			if (pushed) guiKick();
			return pushed;
		},
		/* Boot the guest from a local firmware file instead of the fetched
		 * image.  Accepts a File/Blob, ArrayBuffer or Uint8Array; resolves to
		 * { ok, bytes, ... } or { ok:false, bytes:0, error }.  This is the
		 * same path the HUD file picker takes (acceptance tests call it). */
		async upload(input, name) {
			return applyUpload(input, name);
		},
		/* Boot the guest from a local guest .wasm instead of the bundled
		 * build/busybox-sh-uya.wasm (the same path the HUD "guest wasm" input
		 * and a dropped .wasm file take).  The bytes are validated first: a
		 * rejected module leaves the running guest untouched and resolves to
		 * { ok:false, error }.  Accepts a File/Blob, ArrayBuffer or
		 * Uint8Array. */
		async guest(input, name) {
			return applyGuestUpload(input, name);
		},
		/* Which guest/firmware this tab booted, and why:
		 *   guest    { kind, label, source, url, bytes, sha256, validated, error }
		 *   firmware { kind, name, modules, error }
		 *   query    the raw ?guest= / ?firmware= values (null when absent)
		 * `guest.url` is what the Worker was told to fetch (a blob: URL for an
		 * override), `guest.sha256` the digest of exactly those bytes, so a
		 * reader can prove the override -- not the bundled guest -- booted. */
		bootSource() {
			const firmware = pendingImage
				? {
					kind: pendingImage.source || 'upload',
					name: pendingImage.name,
					modules: (status.upload && status.upload.modules) || 0,
					error: status.uploadError || null,
				}
				: (DEFAULT_FIRMWARE
					? {
						/* The published default: one /2 container the Worker
						 * downloads itself (the facts arrive in `meta`). */
						kind: 'default',
						name: 'image/image.c6img.gz (/2 container)',
						url: DEFAULT_FIRMWARE.url,
						modules: (status.upload && status.upload.source === 'default'
							&& status.upload.modules) || 0,
						error: status.uploadError || null,
					}
					: {
						kind: 'manifest',
						name: 'image/manifest.json + image/image.bin',
						modules: 0,
						error: status.uploadError || null,
					});
			return {
				guest: JSON.parse(JSON.stringify(guestSource)),
				firmware,
				query: {
					guest: bootQuery.guest ? (bootQuery.guest.url || null) : null,
					firmware: bootQuery.firmware ? (bootQuery.firmware.url || null) : null,
				},
			};
		},
		status() {
			const out = JSON.parse(JSON.stringify(status));
			out.cell = cellSize();
			if (ctrl) {
				out.sabAttached = true;
				/* Geometry the Worker/adapter actually read for TIOCGWINSZ. */
				out.sabCols = Atomics.load(ctrl, I.COLS);
				out.sabRows = Atomics.load(ctrl, I.ROWS);
				out.resizeSeq = Atomics.load(ctrl, I.RESIZE_SEQ);
				out.guestOutBytes = Atomics.load(ctrl, I.GUEST_OUT_BYTES);
				out.guestInBytes = Atomics.load(ctrl, I.GUEST_IN_BYTES);
				out.readCalls = Atomics.load(ctrl, I.READ_CALLS);
				out.waitCalls = Atomics.load(ctrl, I.WAIT_CALLS);
				out.outAckBytes = Atomics.load(ctrl, I.OUT_ACK_BYTES);
				out.guestState = Atomics.load(ctrl, I.GUEST_STATE);
				out.inHead = Atomics.load(ctrl, I.IN_HEAD);
				out.inTail = Atomics.load(ctrl, I.IN_TAIL);
				out.outHead = Atomics.load(ctrl, I.OUT_HEAD);
				out.outTail = Atomics.load(ctrl, I.OUT_TAIL);
				out.c6WriteCalls = Atomics.load(ctrl, I.C6_WRITE_CALLS);
				out.c6WriteBytes = Atomics.load(ctrl, I.C6_WRITE_BYTES);
				out.ttyEchoBytes = Atomics.load(ctrl, I.TTY_ECHO_BYTES);
				/* Liveness: the Worker heartbeat and what the tty still owes
				 * the guest/page.  `beatAgeMs` is the honest "how long has
				 * nothing been running" number the watchdog uses. */
				out.workerBeat = Atomics.load(ctrl, I.WORKER_BEAT);
				out.beatAgeMs = Math.max(0, Date.now() - lastBeatAt);
				out.outNotify = Atomics.load(ctrl, I.OUT_NOTIFY);
				out.unreadInput = Math.max(0, Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
				out.undrainedOutput = Math.max(0, Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
				out.stallMs = STALL_MS;
				out.interruptGraceMs = INTERRUPT_GRACE_MS;
				out.visibility = document.visibilityState;
				/* Is a ^C (or any typed byte with 0x03 in it) still queued?  The
				 * page scans the ring it owns; this is the read-only half of the
				 * escalation rule in checkLiveness(). */
				out.interruptQueued = queuedInterrupt();
			}
			out.wedge = status.wedge ? JSON.parse(JSON.stringify(status.wedge)) : null;
			out.guestFault = status.guestFault ? JSON.parse(JSON.stringify(status.guestFault)) : null;
			out.recovery = status.recovery ? JSON.parse(JSON.stringify(status.recovery)) : null;
			/* Is the page still loading (no interactive prompt yet), and what
			 * did it do with a `^C` pressed there?  These are the two facts a
			 * reader needs to tell "the loading screen ignored ^C" from "the
			 * guest was restarted by ^C". */
			out.loading = loadingPhase();
			out.loadInterrupt = status.loadInterrupt ? JSON.parse(JSON.stringify(status.loadInterrupt)) : null;
			out.supervisor = JSON.parse(JSON.stringify(status.supervisor));
			out.pumpMode = 'worker-tty-out';
			return out;
		},
		/* Cursor state as the page sees it (check-cursor-blink.mjs uses it).
		 * `animated` is the renderer's own truth: a cursor cell carrying the
		 * blink class, i.e. the animation is really running - `blink` is only
		 * the option, and xterm also needs the terminal to be focused. */
		cursor() {
			const textarea = term.textarea || null;
			let theme = null;
			try { theme = term.options.theme || null; } catch { /* renderer-only */ }
			return {
				blink: term.options.cursorBlink === true,
				blinkAllowed: CURSOR_BLINK,
				inactiveStyle: term.options.cursorInactiveStyle || CURSOR_INACTIVE_STYLE,
				cursorStyle: term.options.cursorStyle || 'block',
				colour: (theme && theme.cursor) || null,
				background: (theme && theme.background) || null,
				focused: !!(textarea && document.activeElement === textarea &&
					document.hasFocus()),
				visible: pageVisible(),
				bootDone,
				animated: !!(termEl && termEl.querySelector('.xterm-cursor-blink')),
			};
		},
		/* Manual geometry override.  It is not immediately undone: the next
		 * window resize / font re-fit may replace it with the page fit. */
		resize(cols, rows) {
			const c = Math.max(FIT.minCols, Math.min(FIT.maxCols, Number(cols) || status.cols));
			const r = Math.max(FIT.minRows, Math.min(FIT.maxRows, Number(rows) || status.rows));
			term.resize(c, r);
			status.cols = c;
			status.rows = r;
			return { cols: c, rows: r };
		},
		focus() {
			try {
				term.focus();
				return true;
			} catch {
				return false;
			}
		},
		/* Host directory mount.  The real path is the HUD "打开本机目录…"
		 * button (showDirectoryPicker needs a user gesture); these methods are
		 * the same path with the handle injected, which is what the headless
		 * acceptance test uses with an OPFS directory handle. */
		hostDir: {
			supported() {
				return fileSystemAccessSupported();
			},
			status() {
				const out = JSON.parse(JSON.stringify(status.hostDir));
				out.executor = lastHostExecutor ? lastHostExecutor.stats() : null;
				out.mountedHandle = hostMount ? { point: hostMount.point, name: hostMount.name, source: hostMount.source } : null;
				return out;
			},
			pick() {
				return pickHostDir();
			},
			mountHandle(handle, options) {
				return mountHostDirHandle(handle, options || {});
			},
			/* Change the mount point of the granted directory without a picker. */
			remount(point) {
				return remountHostDir(point);
			},
			/* Pure validator (no side effect): the HUD and the tests can ask
			 * what a point would be refused for. */
			validate(point) {
				return validateMountPoint(point, { reserved: ['/host'] });
			},
			unmount() {
				return unmountHostDir();
			},
			restore() {
				return restoreHostDir();
			},
		},
		/* Loading progress.  `state()` is the same object as
		 * window.__C6OS_load (phase, per-asset bytes, error).  `retry()` is
		 * what the overlay's 重试 button calls; `fetchProbe` runs the real
		 * streaming fetch against an arbitrary URL and feeds its samples into
		 * the overlay, so the indeterminate (no Content-Length) rule can be
		 * exercised end to end without a fake server. */
		load: {
			state() {
				return loadUi ? loadUi.probe() : (window.__C6OS_load || null);
			},
			retry(id) {
				return retryAsset(id || (loadUi && loadUi.error ? loadUi.error.id : ''));
			},
			phases: LOAD_ASSETS.map((asset) => asset.id),
			async fetchProbe(url) {
				const target = new URL(String(url), document.baseURI).href;
				const result = await streamFetchBytes(target, {
					onProgress: (sample) => {
						if (loadUi) loadUi.asset({ id: 'probe', label: 'chunked probe', url: target, ...sample });
					},
				});
				return {
					loaded: result.bytes.byteLength,
					total: result.total,
					measured: result.measured,
					declared: result.declared,
					ms: Math.round(result.ms),
					url: target,
				};
			},
		},
		layout: TTY_LAYOUT,
	};

	window.addEventListener('beforeunload', () => {
		if (ctrl) {
			Atomics.store(ctrl, I.PAGE_CLOSED, 1);
			Atomics.notify(ctrl, I.OUT_TAIL);
			Atomics.notify(ctrl, I.IN_HEAD);
		}
		if (worker) worker.postMessage({ type: 'close' });
		/* The supervisor owns the guest Worker handle, so it is the one that
		 * must let it go. */
		supPost({ type: 'stop' });
	});

	/* ---- page-lifecycle wakeups (idle-freeze fix) -------------------------
	 * Whatever stopped the pump -- a throttled interval, a frozen tab, an
	 * occluded window, a sleeping machine -- the moment the page runs again it
	 * must catch up *now*, not at the next timer.  Nothing here advances guest
	 * time or fakes progress: it only drains bytes the Worker already wrote
	 * (and the worker's own `tty-out` message is the primary path). */
	const wakePump = (why) => {
		try { pumpNow(why); } catch { /* never break a lifecycle event */ }
	};
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) wakePump('visible');
	}, { passive: true });
	/* Page Lifecycle API: `freeze`/`resume` fire when the browser suspends and
	 * resumes a background tab (Chromium freezes a hidden tab after a few
	 * minutes and stops every thread it owns, Worker included). */
	document.addEventListener('resume', () => wakePump('resume'), { passive: true });
	window.addEventListener('pageshow', (event) => {
		if (event.persisted) wakePump('pageshow');
	}, { passive: true });
	window.addEventListener('focus', () => wakePump('focus'), { passive: true });

	/* ---- boot ------------------------------------------------------------- */
	renderHud();
	/* Fit the real viewport first: the SAB COLS/ROWS the Worker receives (and
	 * the first TIOCGWINSZ the guest makes) then describe the page, not the
	 * PAGE.cols/rows fallback. */
	fitTerminal();
	if (location.protocol !== 'http:' && location.protocol !== 'https:') {
		fail('page must be served over http(s) so Workers and SAB have a real origin');
		return;
	}
	if (!status.crossOriginIsolated) {
		fail('crossOriginIsolated is false: serve COOP: same-origin + COEP: require-corp');
		return;
	}
	if (!status.sabAvailable) {
		fail('SharedArrayBuffer is unavailable');
		return;
	}
	/* HUD file picker: a real <input type=file>; the label is the button.  The
	 * value is cleared after each pick so re-selecting the same file fires
	 * `change` again. */
	const uploadInput = document.getElementById('image-upload');
	if (uploadInput) {
		uploadInput.addEventListener('change', () => {
			const file = uploadInput.files && uploadInput.files[0];
			uploadInput.value = '';
			if (!file) return;
			void applyUpload(file, file.name);
		});
	}
	/* Guest wasm picker: the same "validate first, then replace" rule as the
	 * firmware box, so a wrong file never kills the running shell. */
	if (guestUploadInput) {
		guestUploadInput.addEventListener('change', () => {
			const file = guestUploadInput.files && guestUploadInput.files[0];
			guestUploadInput.value = '';
			if (!file) return;
			void applyGuestUpload(file, file.name);
		});
	}
	/* Dropping a file anywhere on the page boots it: `.wasm` -> guest,
	 * `.c6img(.gz)`/gzip -> firmware (routeDroppedFile sniffs the magic when
	 * the name says nothing). */
	wireDropTarget();
	/* Host directory: the button calls showDirectoryPicker from the click (the
	 * API needs a user gesture); the unmount button only appears while mounted. */
	wireHostDirUi();
	/* Liveness: the HUD notice + "restart the guest" are the only actions the
	 * page offers when the tty is not being consumed (see checkLiveness). */
	if (wedgeRestartBtn) {
		wedgeRestartBtn.addEventListener('click', () => {
			if (!pageReady || !worker) return;
			note('restart requested from the HUD liveness notice');
			stopWorker();
			startWorker();
		});
	}
	/* Boot from the last uploaded image when OPFS has one; otherwise this is
	 * exactly the previous default-image path (image/manifest.json +
	 * image/image.bin, fetched by the Worker).  The lookup happens before the
	 * first startWorker() so the Worker never starts a default boot only to be
	 * restarted with the cached image.  It is one index read plus one file
	 * read; a missing/slow OPFS falls through to the default. */
	async function bootPage() {
		/* User-supplied artifacts are resolved first, and a rejection is never
		 * fatal: it is recorded on guestSource/uploadError and the bundled
		 * guest + image boot exactly as before. */
		try {
			await prepareGuestSource();
		} catch (err) {
			const detail = String((err && err.message) || err);
			note('guest override failed: ' + detail);
			guestSource = {
				kind: 'default', url: DEFAULT_GUEST.url, label: DEFAULT_GUEST.label,
				source: '', bytes: 0, sha256: '', validated: false,
				error: { source: 'query', code: 'EINTERNAL', message: detail, label: '' },
			};
		}
		let firmwareFromQuery = false;
		try {
			firmwareFromQuery = await prepareFirmwareOverride();
		} catch (err) {
			note('firmware override failed: ' + String((err && err.message) || err));
		}
		/* An explicit ?firmware= wins over the last uploaded image (the cache
		 * would otherwise silently boot the OLD image, which is exactly the
		 * "my override did nothing" failure). */
		if (!firmwareFromQuery) {
			try {
				await restoreCachedImage();
			} catch (err) {
				/* Last guard: a cache bug must never stop the page booting. */
				note('image cache restore failed: ' + String((err && err.message) || err));
			}
		}
		pageReady = true;
		startWorker();
		/* Offer the directory granted in a previous visit.  Chromium usually keeps
		 * the grant across a reload; when it reports 'prompt' the same button
		 * re-requests it, and until then /host simply does not exist for the guest. */
		void restoreHostDir();
	}
	void bootPage();
})();
