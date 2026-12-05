/*
 * tty-layout.mjs — SharedArrayBuffer layout shared by index.html/page.js and
 * worker.js for the c6os wasm-alpine TTY.
 *
 * The page only ever moves raw bytes: xterm `onData` -> IN ring, OUT ring ->
 * `term.write`.  There is NO line editor, history or completion in the page;
 * the guest shell owns command parsing.  Canonical-mode line assembly and ECHO
 * are done by the worker's c6os TTY host (see tty-host.mjs), mirroring what a
 * Linux kernel tty line discipline does for a real terminal.
 *
 * Byte layout (one SharedArrayBuffer):
 *
 *   0                    CTRL_BYTES (64 B)    Int32 control words, TTY_INDEX
 *   CTRL_BYTES           +INPUT_CAP           page -> worker keyboard byte ring
 *   OUTPUT_OFF           +OUTPUT_CAP          worker -> page terminal byte ring
 *
 * Rings are power-of-two sized; byte index i lives at ring[i & mask].
 * Producers publish a monotonically increasing head, consumers a tail.
 * The counters are always advanced with Atomics so both threads agree.
 */

export const CTRL_INTS = 22;

export const TTY_INDEX = Object.freeze({
	// page -> worker input ring
	IN_HEAD: 0, // producer (page) counter, bytes pushed
	IN_TAIL: 1, // consumer (worker) counter, bytes taken
	IN_CLOSED: 2, // page sent EOF (1 = no more input)
	// worker -> page output ring
	OUT_HEAD: 3, // producer (worker) counter, bytes pushed
	OUT_TAIL: 4, // consumer (page) counter, bytes drained
	OUT_CLOSED: 5, // guest exited; informational
	// terminal geometry
	COLS: 6,
	ROWS: 7,
	// lifecycle
	PAGE_CLOSED: 8, // page will never drain again (worker must not block forever)
	GUEST_STATE: 9, // 0=booting 1=running 2=exited
	// honest counters, written by the side that owns the event
	GUEST_OUT_BYTES: 10, // every byte the worker put in the OUT ring
	GUEST_IN_BYTES: 11, // bytes consumed from the IN ring for the guest
	READ_CALLS: 12, // c6_wasm_read calls that returned bytes
	WAIT_CALLS: 13, // Atomics.wait calls in the worker TTY layer
	RESIZE_SEQ: 14, // bumped by the page on every resize
	OUT_ACK_BYTES: 15, // page-side OUT_TAIL snapshot (diagnostic)
	// c6os guest output evidence: bytes that entered the OUT ring through
	// c6_wasm_write (i.e. produced by BusyBox inside c6os), never TTY echo.
	C6_WRITE_CALLS: 16,
	C6_WRITE_BYTES: 17,
	// Bytes echoed by the worker's canonical tty layer (not guest output).
	TTY_ECHO_BYTES: 18,
	// Worker-side process counters (fork/exec/wait), same values as exit stats.
	FORK_COUNT: 19,
	/* ---- idle/liveness channel (idle-freeze fix) -------------------------
	 * The page must not be the only thing that advances the terminal: its
	 * timers are throttled (1/s, then 1/min) or stopped entirely while it is
	 * hidden / occluded / frozen, and the OUT ring then stops being drained
	 * -- the shell looks dead until the tab is looked at again.
	 *
	 * OUT_NOTIFY is the handshake that makes the pump event-driven instead:
	 * the Worker writes bytes into the OUT ring and, only when this word is
	 * 0, sets it to 1 and posts one `tty-out` message.  The page clears it to
	 * 0 *before* it reads OUT_HEAD/OUT_TAIL (so a write that races the drain
	 * always re-posts) and then drains.  Exactly one message is in flight per
	 * drain, no polling, and a message task is not a timer: it runs in a
	 * hidden tab. */
	OUT_NOTIFY: 20,
	/* Monotonic Worker liveness counter.  Bumped by the tty host on every
	 * idle wake (a blocking read/poll with nothing to do) and on every write.
	 * If the page has queued input and this counter has not moved for
	 * STALL_MS, no thread is consuming it: the guest is spinning or the
	 * Worker is gone.  That is the only honest way for the page to tell
	 * "slow" from "dead" -- a frozen or terminated Worker delivers no
	 * event. */
	WORKER_BEAT: 21,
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

/** Allocate the page/worker transport. Requires cross-origin isolation. */
export function createTtySab() {
	if (typeof SharedArrayBuffer !== 'function') {
		throw new Error(
			'SharedArrayBuffer is unavailable: the page must be cross-origin ' +
			'isolated (serve COOP: same-origin + COEP: require-corp)'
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
		throw new Error('TTY SAB size ' + sab.byteLength + ' != expected ' + TTY_LAYOUT.sabBytes);
	}
	return {
		ctrl: new Int32Array(sab, 0, CTRL_INTS),
		input: new Uint8Array(sab, TTY_LAYOUT.inputOff, INPUT_CAP),
		output: new Uint8Array(sab, TTY_LAYOUT.outputOff, OUTPUT_CAP),
	};
}
