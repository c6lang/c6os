/*
 * Shared SharedArrayBuffer layout for the wasm-alpine browser TTY.
 *
 * Both sides of the Worker boundary must agree on these numbers, so the page
 * imports this module directly (alpine-page.js is an ES module) and the Worker
 * bundle imports it too.  Nothing here touches the DOM or Node APIs.
 *
 * Byte layout (one SharedArrayBuffer):
 *
 *   0                    CTRL_BYTES (72 B)   Int32 control words, see TTY_INDEX
 *   CTRL_BYTES           INPUT_OFF+INPUT_CAP  page -> guest  keyboard byte ring
 *   OUTPUT_OFF           ...+OUTPUT_CAP       guest -> page  terminal byte ring
 *
 * The rings are power-of-two sized so a byte index can be masked.  Producers
 * publish a monotonically increasing head; consumers publish a tail.  The
 * buffers are shared, so this is the only path between the page's main thread
 * and the Worker while the Worker is blocked inside a guest read(2).
 *
 * LAYOUT VERSION (do not reorder existing words)
 *   The first 16 words are the original wasm32 layout.  OUT_NOTIFY and
 *   WORKER_BEAT were appended for the liveness watchdog, so CTRL_BYTES grew
 *   from 64 to 72 and the SAB grew by 8 bytes.  Both sides verify the SAB
 *   size (attachTtyViews) and the page also verifies the `ctrlInts` the Worker
 *   reports in its `tty-attached` stage message: a cached page paired with a
 *   fresh Worker (or the reverse) fails loudly with a layout-mismatch message
 *   instead of silently reading the wrong words.  Never reuse this buffer
 *   layout with a different meaning.
 */

export const CTRL_INTS = 18;

export const TTY_INDEX = Object.freeze({
	// page -> worker input ring
	IN_HEAD: 0, // producer (page) counter, bytes pushed
	IN_TAIL: 1, // consumer (worker) counter, bytes taken
	IN_CLOSED: 2, // page sent EOF (1 = no more input)
	// worker -> page output ring
	OUT_HEAD: 3, // producer (worker) counter, bytes pushed
	OUT_TAIL: 4, // consumer (page) counter, bytes drained
	OUT_CLOSED: 5, // guest exited; page may stop waiting (informational)
	// terminal geometry
	COLS: 6,
	ROWS: 7,
	// lifecycle
	PAGE_CLOSED: 8, // page will never drain again (worker must not block forever)
	GUEST_STATE: 9, // 0=booting 1=running 2=exited
	// honest counters, written by the side that owns the event
	GUEST_OUT_BYTES: 10,
	GUEST_IN_BYTES: 11,
	READ_CALLS: 12,
	WAIT_CALLS: 13,
	RESIZE_SEQ: 14,
	OUT_ACK_BYTES: 15,
	/* ---- liveness channel (app-spin containment) -------------------------
	 * OUT_NOTIFY is the output wake handshake.  The Worker writes bytes into
	 * the OUT ring and, only when this word is 0, sets it to 1 and posts one
	 * `tty-out` message.  The page clears it to 0 *before* it reads
	 * OUT_HEAD/OUT_TAIL (so a write that races the drain always re-posts) and
	 * then drains.  Exactly one message is in flight per drain, no polling,
	 * and a message task is not a timer: it runs in a hidden tab. */
	OUT_NOTIFY: 16,
	/* Monotonic Worker liveness counter.  Bumped by the tty layer on every
	 * blocking idle wake (a read/poll with nothing to do), on every guest
	 * write, and when it consumes a VINTR.  If the page has queued input and
	 * this counter has not moved for STALL_MS, no thread is consuming it: the
	 * guest is spinning (it never reaches the tty) or the Worker is gone.
	 * That is the only honest way for the page to tell "slow" from "dead" --
	 * a frozen or terminated Worker delivers no event. */
	WORKER_BEAT: 17,
});

export const INPUT_CAP = 8192;
export const OUTPUT_CAP = 262144;

export const TTY_LAYOUT = Object.freeze({
	ctrlInts: CTRL_INTS,
	ctrlBytes: CTRL_INTS * 4,
	inputCap: INPUT_CAP,
	outputCap: OUTPUT_CAP,
	inputMask: INPUT_CAP - 1,
	outputMask: OUTPUT_CAP - 1,
	inputOff: CTRL_INTS * 4,
	outputOff: CTRL_INTS * 4 + INPUT_CAP,
	sabBytes: CTRL_INTS * 4 + INPUT_CAP + OUTPUT_CAP,
	index: TTY_INDEX,
});

/** Allocate the page/worker transport.  Requires cross-origin isolation. */
export function createTtySab() {
	if (typeof SharedArrayBuffer !== 'function') {
		throw new Error(
			'SharedArrayBuffer is unavailable: the page must be cross-origin ' +
			'isolated (COOP: same-origin + COEP: require-corp, or coi-serviceworker.js)'
		);
	}
	return new SharedArrayBuffer(TTY_LAYOUT.sabBytes);
}

/** Create the typed-array views over an existing SharedArrayBuffer. */
export function attachTtyViews(sab) {
	if (typeof SharedArrayBuffer !== 'function' || !(sab instanceof SharedArrayBuffer)) {
		throw new Error('attachTtyViews needs a SharedArrayBuffer');
	}
	if (sab.byteLength !== TTY_LAYOUT.sabBytes) {
		/* Loud, never silent: a page and a Worker from different builds would
		 * disagree about every word after OUT_ACK_BYTES. */
		throw new Error(
			'TTY layout mismatch: SAB is ' + sab.byteLength + ' bytes, this build ' +
			'expects ' + TTY_LAYOUT.sabBytes + ' (' + CTRL_INTS + ' control ints). ' +
			'Reload the page; a cached alpine-page.js/alpine-worker.bundle.js pair ' +
			'from different versions cannot share a terminal.'
		);
	}
	return {
		ctrl: new Int32Array(sab, 0, CTRL_INTS),
		input: new Uint8Array(sab, TTY_LAYOUT.inputOff, INPUT_CAP),
		output: new Uint8Array(sab, TTY_LAYOUT.outputOff, OUTPUT_CAP),
	};
}