/*
 * Worker-side TTY state: the fd 0 read ring and the fd 1/2 write ring.
 *
 * fd 0 (guest read) blocks in Atomics.wait until the page pushes keyboard
 * bytes.  It only reports EOF when the page explicitly closed the input, never
 * because the ring happened to be empty.
 *
 * fd 1/2 (guest write) copies bytes into the output ring; when the ring is
 * full it waits for the page to publish a new tail (flow control).  If the page
 * is gone (PAGE_CLOSED) the write fails with EPIPE instead of hanging forever.
 *
 * All counters written to the control block are honest: they count bytes that
 * actually crossed the ring, not bytes someone intended to write.
 */
import { TTY_INDEX as I, TTY_LAYOUT } from './tty-layout.mjs';

let state = null;
let observer = null;

/** Optional synchronous hook (used by entry-worker to publish byte counters). */
export function setTtyObserver(fn) {
	observer = typeof fn === 'function' ? fn : null;
}

function notifyObserver() {
	if (!observer) return;
	try {
		observer(ttyStats());
	} catch {
		// A diagnostics hook must never break guest I/O.
	}
}

function ttyError(code, message) {
	const error = new Error(code + ': ' + message);
	error.code = code;
	return error;
}

/*
 * Terminal line discipline interrupt: the VINTR byte is consumed by the TTY,
 * not handed to the guest as data.  The host turns this into a real SIGINT
 * for the foreground process; `errno`/`signal` are the contract that survives
 * vfs.mjs's VfsError translation.
 */
export class TtyInterrupt extends Error {
	constructor() {
		super('EINTR: terminal interrupt (SIGINT)');
		this.name = 'TtyInterrupt';
		this.code = 'EINTR';
		this.errno = 4; // EINTR
		this.signal = 2; // SIGINT
	}
}

/** Attach the page-provided transport.  Must run before the guest starts. */
export function attachTty(views) {
	if (!views || !views.ctrl || !views.input || !views.output) {
		throw new Error('attachTty: { ctrl, input, output } views are required');
	}
	state = {
		ctrl: views.ctrl,
		input: views.input,
		output: views.output,
		inMask: TTY_LAYOUT.inputMask,
		outCap: TTY_LAYOUT.outputCap,
		outMask: TTY_LAYOUT.outputMask,
	};
	return state;
}

export function isTtyAttached() {
	return state !== null;
}

export function ttyControl() {
	return state ? state.ctrl : null;
}

export function ttyColumns() {
	if (!state) return 80;
	const cols = Atomics.load(state.ctrl, I.COLS);
	return cols >= 20 && cols <= 1000 ? cols : 80;
}

export function ttyRows() {
	if (!state) return 24;
	const rows = Atomics.load(state.ctrl, I.ROWS);
	return rows >= 4 && rows <= 500 ? rows : 24;
}

/*
 * Readiness for poll(2)/ppoll(2).  The SAB is the only stdin, so this is the
 * honest byte count the guest could read right now; null would mean "unknown"
 * and would make a full-screen app poll forever even after a key arrived.
 */
export function ttyInputAvailable() {
	if (!state) return 0;
	const head = Atomics.load(state.ctrl, I.IN_HEAD);
	const tail = Atomics.load(state.ctrl, I.IN_TAIL);
	return head > tail ? head - tail : 0;
}

/*
 * Line-discipline interrupt without a guest read(2).
 *
 * A real terminal acts on VINTR when the byte is typed: the foreground
 * process receives SIGINT even when it is not blocked in read(0) (ping(1)
 * loops on its own ICMP socket and never reads stdin).  ttyRead() can only
 * catch the byte while the guest is reading fd 0, so the host calls this at a
 * syscall boundary as well.
 *
 * Returns true when 0x03 was pending.  Matching a canonical line discipline,
 * the bytes before the interrupt in that ring are discarded (they were typed
 * on the line the user cancelled) and the 0x03 itself is consumed so neither
 * ttyRead() nor a second boundary can deliver the same SIGINT again.  With no
 * 0x03 in the ring nothing is consumed: ordinary typed text stays queued for
 * the guest's next read.
 */
export function ttyTakePendingInterrupt() {
	if (!state) return false;
	const { ctrl, input, inMask } = state;
	const head = Atomics.load(ctrl, I.IN_HEAD);
	const tail = Atomics.load(ctrl, I.IN_TAIL);
	if (head <= tail) return false;
	let intrAt = -1;
	for (let index = 0; index < head - tail; index++) {
		if (input[(tail + index) & inMask] === 0x03) {
			intrAt = index;
			break;
		}
	}
	if (intrAt < 0) return false;
	Atomics.store(ctrl, I.IN_TAIL, tail + intrAt + 1);
	Atomics.notify(ctrl, I.IN_TAIL);
	// Consuming a VINTR proves this thread is running: it is also a heartbeat.
	Atomics.add(ctrl, I.WORKER_BEAT, 1);
	notifyObserver();
	return true;
}

/** Worker side: consume a pending kill request (true exactly once per ask). */
export function ttyTakeKillRequest() {
	if (!state) return false;
	return Atomics.exchange(state.ctrl, I.KILL_REQ, 0) === 1;
}

/** Is a kill request pending without consuming it? (diagnostics only) */
export function ttyKillRequested() {
	if (!state) return false;
	return Atomics.load(state.ctrl, I.KILL_REQ) === 1;
}

/*
 * Publish the honest back-edge total from env.__budget's poll.  The page reads
 * this word to tell an instrumented, running-with-a-checker guest from one
 * where nothing is checking at all; while the Worker is wedged it is the only
 * evidence that arrives.
 */
export function ttyPublishBudgetEdges(edges) {
	if (!state) return;
	Atomics.store(state.ctrl, I.BUDGET_EDGES, edges | 0);
}

/** Total loop back edges executed so far (0 when nothing was published). */
export function ttyBudgetEdges() {
	if (!state) return 0;
	return Atomics.load(state.ctrl, I.BUDGET_EDGES);
}

/* Vfs calls readSync(0, buffer, 0, len, null) from a guest read(2). */
export function ttyRead(buffer, offset, length) {
	if (!state) return 0;
	offset = offset | 0;
	const len = length === undefined || length === null ? buffer.byteLength - offset : length | 0;
	if (len <= 0) return 0;
	if (offset < 0 || offset + len > buffer.byteLength) {
		throw ttyError('EINVAL', 'ttyRead buffer range');
	}

	const { ctrl, input, inMask } = state;
	Atomics.add(ctrl, I.READ_CALLS, 1);

	for (;;) {
		const head = Atomics.load(ctrl, I.IN_HEAD);
		const tail = Atomics.load(ctrl, I.IN_TAIL);
		const available = head - tail;
		if (available > 0) {
			const n = Math.min(available, len);
			let intrAt = -1;
			for (let index = 0; index < n; index++) {
				if (input[(tail + index) & inMask] === 0x03) {
					intrAt = index;
					break;
				}
			}
			if (intrAt >= 0) {
				// VINTR is a line-discipline action, not data for cat(1).
				// Consume the byte so a retry cannot see it again, then let
				// the host deliver SIGINT to the foreground guest process.
				const consumed = intrAt + 1;
				Atomics.store(ctrl, I.IN_TAIL, tail + consumed);
				Atomics.notify(ctrl, I.IN_TAIL);
				notifyObserver();
				throw new TtyInterrupt();
			}
			for (let index = 0; index < n; index++) {
				buffer[offset + index] = input[(tail + index) & inMask];
			}
			Atomics.store(ctrl, I.IN_TAIL, tail + n);
			Atomics.notify(ctrl, I.IN_TAIL);
			Atomics.add(ctrl, I.GUEST_IN_BYTES, n);
			notifyObserver();
			return n;
		}
		// The page closed the keyboard: this is a real EOF, not a guess.
		if (Atomics.load(ctrl, I.IN_CLOSED)) return 0;
		// A user who typed nothing yet is not an error: wait for the page.
		Atomics.add(ctrl, I.WAIT_CALLS, 1);
		Atomics.wait(ctrl, I.IN_HEAD, head, 250);
		// Idle wake (250 ms timeout or a page notify): the Worker is alive and
		// this terminal is still being serviced.  A frozen beat is what the
		// page calls "nobody is reading the tty" (see WORKER_BEAT).
		Atomics.add(ctrl, I.WORKER_BEAT, 1);
	}
}

/* Vfs calls writeSync(1, buffer, off) from a guest write(2). */
export function ttyWrite(view) {
	if (!state) return view.byteLength;
	const { ctrl, output, outCap, outMask } = state;
	let written = 0;

	while (written < view.byteLength) {
		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		const free = outCap - (head - tail);
		if (free > 0) {
			const n = Math.min(free, view.byteLength - written);
			for (let index = 0; index < n; index++) {
				output[(head + index) & outMask] = view[written + index];
			}
			Atomics.store(ctrl, I.OUT_HEAD, head + n);
			Atomics.notify(ctrl, I.OUT_HEAD);
			written += n;
			continue;
		}
		if (Atomics.load(ctrl, I.PAGE_CLOSED)) {
			throw ttyError('EPIPE', 'terminal page closed while guest was writing');
		}
		Atomics.add(ctrl, I.WAIT_CALLS, 1);
		Atomics.wait(ctrl, I.OUT_TAIL, tail, 250);
		Atomics.add(ctrl, I.WORKER_BEAT, 1);
	}

	Atomics.add(ctrl, I.GUEST_OUT_BYTES, written);
	// Guest output is the other proof of life: a boot prompt or a running
	// command keeps the beat moving even if it never reads stdin.
	Atomics.add(ctrl, I.WORKER_BEAT, 1);
	notifyObserver();
	return written;
}

export function ttyStats() {
	if (!state) {
		return {
			guestOutBytes: 0, guestInBytes: 0, readCalls: 0, waitCalls: 0,
			outAcked: 0, cols: 80, rows: 24, inputClosed: false, guestState: 0,
			budgetEdges: 0, killRequested: false,
		};
	}
	const ctrl = state.ctrl;
	return {
		guestOutBytes: Atomics.load(ctrl, I.GUEST_OUT_BYTES),
		guestInBytes: Atomics.load(ctrl, I.GUEST_IN_BYTES),
		readCalls: Atomics.load(ctrl, I.READ_CALLS),
		waitCalls: Atomics.load(ctrl, I.WAIT_CALLS),
		outAcked: Atomics.load(ctrl, I.OUT_ACK_BYTES),
		cols: ttyColumns(),
		rows: ttyRows(),
		inputClosed: Atomics.load(ctrl, I.IN_CLOSED) === 1,
		guestState: Atomics.load(ctrl, I.GUEST_STATE),
		budgetEdges: Atomics.load(ctrl, I.BUDGET_EDGES),
		killRequested: Atomics.load(ctrl, I.KILL_REQ) === 1,
	};
}
