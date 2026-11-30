/*
 * Dedicated Worker entry for the wasm-linux browser spike.
 *
 * It puts build/wasm-linux/hello.wasm (fetched over HTTP) into an in-memory
 * VFS and calls the UNMODIFIED runWasm() from tools/wasm-linux/linux-host.mjs.
 * Guest bytes written to fd 1 are captured by fs-shim.mjs, so the page can
 * display real guest stdout.  There is no TTY/input support in this spike.
 */
import './globals-install.mjs';
import fs, {
	__spikeReset,
	__spikeGuestStdout,
	__spikeGuestStderr,
	__spikeGuestStdoutBytes,
	__spikeGuestStderrBytes,
	__spikeGuestDroppedBytes,
} from './fs-shim.mjs';
import { processShim, __spikeHostStdout, __spikeHostStderr } from './process-shim.mjs';
import { runWasm } from '../../wasm-linux/linux-host.mjs';

const startedAt = Date.now();

const ENV = {
	scope: (() => {
		try {
			return self.constructor.name;
		} catch {
			return 'unknown';
		}
	})(),
	hasWindow: typeof window !== 'undefined',
	hasDocument: typeof document !== 'undefined',
	// NB: do not write `typeof require` here: esbuild rewrites that free
	// identifier to its internal __require() helper, which is always defined
	// in a bundle.  Probe the real global object instead.
	hasRequire: typeof globalThis.require !== 'undefined',
	userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a',
	location: (() => {
		try {
			return self.location.href;
		} catch {
			return 'n/a';
		}
	})(),
	crossOriginIsolated: self.crossOriginIsolated === true,
	sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
	processShim: processShim.versions.spike,
};

function post(message) {
	self.postMessage(message);
}

function failureText(error) {
	return error && error.stack ? error.stack : String(error);
}

async function main() {
	post({ type: 'stage', stage: 'worker-start', env: ENV });

	__spikeReset();
	fs.mkdirSync('/root', { recursive: true });

	const wasmUrl = new URL('/hello.wasm', self.location.href);
	const response = await fetch(wasmUrl, { cache: 'no-store' });
	if (!response.ok) {
		throw new Error('fetch ' + wasmUrl.href + ' -> HTTP ' + response.status);
	}
	const wasmBytes = new Uint8Array(await response.arrayBuffer());
	fs.writeFileSync('/root/hello.wasm', wasmBytes);
	post({ type: 'stage', stage: 'wasm-in-memfs', wasmBytes: wasmBytes.byteLength });

	let rc = -1;
	let error = null;
	try {
		rc = runWasm('/root/hello.wasm', {
			root: '/root',
			cwd: '/',
			argv: ['hello'],
			env: { PATH: '/usr/bin:/bin', HOME: '/root', TMPDIR: '/tmp' },
			verbose: false,
			hostExec: { enabled: false },
		});
	} catch (err) {
		error = failureText(err);
	}

	post({
		type: 'done',
		rc,
		error,
		guestStdout: __spikeGuestStdout(),
		guestStderr: __spikeGuestStderr(),
		guestStdoutBytes: __spikeGuestStdoutBytes(),
		guestStderrBytes: __spikeGuestStderrBytes(),
		guestDroppedBytes: __spikeGuestDroppedBytes(),
		hostStdout: __spikeHostStdout(),
		hostStderr: __spikeHostStderr(),
		wasmBytes: wasmBytes.byteLength,
		elapsedMs: Date.now() - startedAt,
		env: ENV,
	});
}

main().catch((err) => {
	post({
		type: 'done',
		rc: -1,
		error: failureText(err),
		guestStdout: '',
		guestStderr: '',
		guestStdoutBytes: 0,
		guestStderrBytes: 0,
		guestDroppedBytes: 0,
		hostStdout: __spikeHostStdout(),
		hostStderr: __spikeHostStderr(),
		wasmBytes: 0,
		elapsedMs: Date.now() - startedAt,
		env: ENV,
	});
});
