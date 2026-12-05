/*
 * hostdir-mock-worker.mjs — the "page main thread" for check-hostdir-node.mjs.
 *
 * Under Node there is no page, so this worker thread plays the part the page
 * plays in a browser: it owns the (mock) FileSystemDirectoryHandle, awaits the
 * real File System Access-shaped calls, and answers the guest thread through
 * the SharedArrayBuffer bridge.  The guest thread (the parent) is parked in
 * Atomics.wait inside a syscall while this one runs, exactly like the browser
 * page is free while the guest Worker blocks.
 *
 * workerData: { dir, sab, payloadBytes, withMove }
 * Messages in:  { type: 'hostfs-request', op, args }  (from the bridge)
 *               { type: 'stats', id }                 (perf snapshot, no teardown)
 *               { type: 'close' }                     (test teardown)
 * Messages out: { type: 'ready' }, { type: 'log' }, { type: 'closed' },
 *               { type: 'stats', id, stats }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { createMockDirectoryHandle } from './hostdir-mock-handle.mjs';
import { HostFsExecutor } from '../web/hostdir-executor.mjs';

const handle = createMockDirectoryHandle(workerData.dir, {
	withMove: workerData.withMove !== false,
});
const executor = new HostFsExecutor({
	handle,
	sab: workerData.sab,
	payloadBytes: workerData.payloadBytes,
	log: (line) => parentPort.postMessage({ type: 'log', line: String(line) }),
});

parentPort.on('message', (message) => {
	if (!message || typeof message !== 'object') return;
	if (message.type === 'hostfs-request') {
		/* Always answers (errno on failure): the guest thread is parked until
		 * the SAB reply lands. */
		void executor.serve(message);
		return;
	}
	if (message.type === 'stats') {
		/* A live snapshot for the "idle traffic is zero" measurement: the
		 * executor keeps answering, nothing is torn down. */
		parentPort.postMessage({ type: 'stats', id: message.id, stats: executor.stats() });
		return;
	}
	if (message.type === 'close') {
		void executor.close().then(() => {
			parentPort.postMessage({ type: 'closed', stats: executor.stats() });
		});
	}
});

parentPort.postMessage({ type: 'ready' });
