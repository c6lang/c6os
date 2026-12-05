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
import { createRuntime, loadWasmAsset } from './adapter.mjs';
import { parseFirmwareContainer } from './image-firmware.mjs';
import { createNetBridge } from './net-bridge.mjs';
import { ImageFs } from './vfs.mjs';
import { SabTty } from './tty-host.mjs';
import { TTY_INDEX as I } from './tty-layout.mjs';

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

async function fetchBinary(url) {
	const res = await fetch(url, { cache: 'no-store' });
	if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
	return new Uint8Array(await res.arrayBuffer());
}
async function fetchJson(url) {
	const res = await fetch(url, { cache: 'no-store' });
	if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
	return res.json();
}

/* ---- manual firmware upload -------------------------------------------- */
/* page.js has already inflated and validated the file (so a bad upload never
 * reaches this Worker and the previous guest keeps running).  The start
 * message still carries the *file* bytes, because this Worker owns the real
 * boot path: sniff the gzip magic and inflate here, then parse the container
 * with the same shared module the packer uses.  `imageManifestUrl` /
 * `imageBlobUrl` are ignored when firmware is supplied. */
function asBytes(value, what) {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	throw new Error(`${what} must be an ArrayBuffer or Uint8Array`);
}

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
	const fileBytes = asBytes(message.imageFirmwareBytes, 'imageFirmwareBytes');
	const encoding = isGzip(fileBytes) ? 'gzip' : 'raw';
	const container = encoding === 'gzip' ? await inflateGzip(fileBytes) : fileBytes;
	post({ type: 'stage', stage: 'upload-parse' });
	const { manifest, blob, meta } = parseFirmwareContainer(container);
	return { name, encoding, fileBytes, container, manifest, blob, meta };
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
	Atomics.store(ctrl, I.GUEST_STATE, 0);
	Atomics.store(ctrl, I.COLS, message.cols || 100);
	Atomics.store(ctrl, I.ROWS, message.rows || 30);

	const net = await startNetBridge(message);

	post({ type: 'stage', stage: 'fetch' });
	/* Uploaded firmware replaces the fetched image pair entirely; otherwise
	 * the page boots the staged image/manifest.json + image/image.bin. */
	const firmware = message.imageFirmwareBytes
		? await loadUploadedFirmware(message)
		: null;
	const [c6osBytes, guestBytes, agentAsset] = await Promise.all([
		fetchBinary(message.c6osUrl),
		fetchBinary(message.guestUrl),
		message.agentGzUrl || message.agentUrl
			? loadWasmAsset({ gzUrl: message.agentGzUrl || null, url: message.agentUrl || null }, 'uya-agent-tui')
			: Promise.resolve(null),
	]);
	let manifest;
	let blob;
	if (firmware) {
		manifest = firmware.manifest;
		blob = firmware.blob;
	} else {
		[manifest, blob] = await Promise.all([
			fetchJson(message.imageManifestUrl),
			fetchBinary(message.imageBlobUrl),
		]);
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
					? `, ${agentAsset.transferBytes} B fetched)` : ')') +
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

	const fs = new ImageFs(manifest, blob);
	const image = { manifest, blob };
	post({ type: 'stage', stage: 'instantiate' });
	rt = await createRuntime({
		c6osWasm: c6osBytes,
		guestWasm: guestBytes,
		agentWasm: agentBytes || undefined,
		agentWasmEncoding: agentAsset ? agentAsset.encoding : undefined,
		agentWasmTransferBytes: agentAsset ? agentAsset.transferBytes : 0,
		image,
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
	 * gone.  This is not a shell: the guest process has exited. */
	pumpTimer = setInterval(() => {
		if (!tty) return;
		try {
			tty.pumpInput();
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
			await boot(message);
		} else if (message.type === 'poke') {
			if (!tty) return;
			tty.pumpInput();
			post({ type: 'echo', sab: snapshot() });
		} else if (message.type === 'close') {
			if (pumpTimer) clearInterval(pumpTimer);
			if (bridge) { bridge.terminate(); bridge = null; }
			if (tty) tty.pageClosed();
		}
	} catch (err) {
		console.error('[worker] fatal: ' + (err && err.stack ? err.stack : err));
		post({ type: 'error', error: String((err && err.message) || err) });
	}
};