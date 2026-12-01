/* Page driver for the wasm-linux browser spike.
 *
 * It starts the esbuild Worker bundle, mirrors its stdout into the DOM, and
 * exposes window.__SPIKE_STATUS__ so check-spike.mjs can assert on real data
 * through the DevTools protocol.
 */
(() => {
	'use strict';

	const out = document.getElementById('out');
	const status = {
		state: 'BOOT',
		worker: false,
		workerUrl: 'spike-worker.bundle.js',
		pageUrl: location.href,
		userAgent: navigator.userAgent,
	};
	window.__SPIKE_STATUS__ = status;

	const append = (text) => {
		out.textContent += text;
	};

	append('starting ' + status.workerUrl + ' as a module Worker...\n');

	let worker;
	try {
		worker = new Worker(status.workerUrl, { type: 'module', name: 'wasm-linux-spike' });
	} catch (err) {
		status.state = 'SPIKE-FAIL';
		status.error = 'Worker constructor: ' + (err && err.message ? err.message : String(err));
		append('[fail] ' + status.error + '\n');
		document.title = status.state;
		return;
	}
	status.worker = true;

	worker.onmessage = (event) => {
		const message = event.data || {};
		if (message.type === 'stage') {
			status.stage = message.stage;
			if (message.env) status.workerEnvironment = message.env;
			append(
				'[stage] ' + message.stage +
				(message.wasmBytes ? ' (' + message.wasmBytes + ' bytes)' : '') + '\n'
			);
			return;
		}
		if (message.type !== 'done') return;

		status.stage = 'done';
		status.rc = message.rc;
		status.error = message.error;
		status.guestStdout = message.guestStdout;
		status.guestStderr = message.guestStderr;
		status.guestStdoutBytes = message.guestStdoutBytes;
		status.guestStderrBytes = message.guestStderrBytes;
		status.guestDroppedBytes = message.guestDroppedBytes;
		status.hostStdout = message.hostStdout;
		status.hostStderr = message.hostStderr;
		status.wasmBytes = message.wasmBytes;
		status.elapsedMs = message.elapsedMs;
		status.workerEnvironment = message.env;

		if (message.guestStdout) append(message.guestStdout);
		if (message.guestStderr) append('[guest stderr]\n' + message.guestStderr);

		const ok =
			message.rc === 0 &&
			message.guestStdout === 'hello wasm32-linux\n' &&
			!message.error;
		status.state = ok ? 'SPIKE-OK' : 'SPIKE-FAIL';
		append(
			'[status] ' + status.state + ' (rc=' + message.rc +
			', guest stdout bytes=' + message.guestStdoutBytes + ')\n'
		);
		if (!ok) {
			append('[fail] rc=' + message.rc + ' error=' + (message.error || '<none>') + '\n');
			if (message.hostStderr) append('[worker stderr]\n' + message.hostStderr + '\n');
		}
		document.title = status.state;
	};

	worker.onerror = (event) => {
		status.state = 'SPIKE-FAIL';
		status.error =
			'Worker error: ' + (event.message || 'unknown') +
			(event.filename ? ' at ' + event.filename + ':' + event.lineno : '');
		append('[worker error] ' + status.error + '\n');
		document.title = status.state;
		if (typeof event.preventDefault === 'function') event.preventDefault();
	};

	worker.onmessageerror = () => {
		status.state = 'SPIKE-FAIL';
		status.error = 'Worker message could not be deserialized';
		append('[worker error] ' + status.error + '\n');
		document.title = status.state;
	};
})();
