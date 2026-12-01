/*
 * Minimal `process` implementation for the wasm-alpine browser Worker.
 *
 * tools/wasm-linux/linux-host.mjs reads process.env / process.argv / cwd() /
 * hrtime.bigint() and writes diagnostics to process.stdout/stderr.  It also
 * asks `process.stdin/stdout/stderr.isTTY` for isatty(2) and reads
 * process.stdout.columns/rows for TIOCGWINSZ.  The browser Worker has no Node
 * process, so esbuild --inject replaces the free `process` identifier in the
 * bundle with `processShim` below.
 *
 * Guest stdio is NOT routed through these streams: guest fd 0/1/2 live in
 * fs-shim.mjs + tty-state.mjs.  These streams only collect host diagnostics,
 * which the Worker reports separately so they never look like shell output.
 */
import { isTtyAttached, ttyColumns, ttyRows } from './tty-state.mjs';

const MAX_HOST_BYTES = 1024 * 1024;

function makeStream(fd) {
	const chunks = [];
	let bytes = 0;
	let dropped = 0;
	const stream = {
		fd,
		get isTTY() {
			return isTtyAttached();
		},
		get columns() {
			return ttyColumns();
		},
		get rows() {
			return ttyRows();
		},
		write(chunk, encoding, callback) {
			if (typeof encoding === 'function') {
				callback = encoding;
				encoding = undefined;
			}
			const text =
				typeof chunk === 'string'
					? chunk
					: new TextDecoder(encoding || 'utf-8').decode(chunk);
			if (bytes + text.length > MAX_HOST_BYTES) dropped += text.length;
			else {
				chunks.push(text);
				bytes += text.length;
			}
			if (typeof callback === 'function') callback();
			return true;
		},
		on() {
			return stream;
		},
		once() {
			return stream;
		},
		off() {
			return stream;
		},
		_text() {
			return chunks.join('');
		},
		_stats() {
			return { bytes, dropped };
		},
	};
	return stream;
}

const stdoutStream = makeStream(1);
const stderrStream = makeStream(2);

function nowNanos() {
	if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
		// performance.now() is relative to Worker start (like CLOCK_MONOTONIC).
		return BigInt(Math.round(performance.now() * 1e6));
	}
	return BigInt(Date.now()) * 1000000n;
}

function hrtime(previous) {
	const ns = nowNanos();
	let seconds = Number(ns / 1000000000n);
	let nanos = Number(ns % 1000000000n);
	if (previous) {
		seconds -= previous[0];
		nanos -= previous[1];
		if (nanos < 0) {
			nanos += 1e9;
			seconds -= 1;
		}
	}
	return [seconds, nanos];
}
hrtime.bigint = nowNanos;

const processShim = {
	title: 'wasm-alpine-tty-worker',
	browser: false,
	env: {
		PATH: '/bin:/usr/bin',
		HOME: '/home/user',
		TMPDIR: '/tmp',
	},
	argv: ['node', 'wasm-alpine-tty-worker'],
	execPath: '/bin/busybox',
	platform: 'linux',
	arch: 'wasm32',
	versions: { 'wasm-alpine-pages': 'browser-tty', node: '0.0.0-browser' },
	pid: 1,
	cwd: () => '/home/user',
	chdir: () => {
		throw new Error('process.chdir is not available in the browser Worker');
	},
	hrtime,
	nextTick: (fn, ...args) => {
		queueMicrotask(() => fn(...args));
	},
	exit: (code = 0) => {
		throw new Error('process.exit(' + code + ') called inside the Worker');
	},
	exitCode: 0,
	stdout: stdoutStream,
	stderr: stderrStream,
	stdin: {
		fd: 0,
		get isTTY() {
			return isTtyAttached();
		},
		readable: true,
		read: () => null,
	},
	emitWarning: (message) => {
		stderrStream.write('warning: ' + String(message) + '\n');
	},
	on: () => processShim,
	once: () => processShim,
	off: () => processShim,
	removeListener: () => processShim,
	removeAllListeners: () => processShim,
};

export function __hostStdout() {
	return stdoutStream._text();
}

export function __hostStderr() {
	return stderrStream._text();
}

export { processShim };
