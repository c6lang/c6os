/*
 * tty-host.mjs — worker-side c6os TTY host over the SharedArrayBuffer ring.
 *
 * c6os exposes a real termios image (TCGETS/TCSETS are implemented in
 * abi/wasm-linux/wasm_syscall.c6) but deliberately has no line discipline:
 * `read(2)` on fd 0 calls the host `c6_wasm_read`, `write(2)` calls
 * `c6_wasm_write`.  This class supplies the missing kernel-side pieces:
 *
 *   - canonical input: bytes are accumulated until NL, with erase (DEL/BS),
 *     CR -> NL when ICRNL is set, and Ctrl-D EOF on an empty line;
 *   - ECHO: typed bytes are echoed back to the OUT ring, exactly like a real
 *     terminal driver.  This is NOT a page-side line editor: xterm sends raw
 *     keys and the guest shell still owns parsing/execution;
 *   - raw mode: when the guest clears ICANON/ECHO with TCSETS, bytes are
 *     delivered and echoed according to the guest's termios image;
 *   - backpressure: writes block in Atomics.wait when the page has not drained
 *     the OUT ring, reads block in Atomics.wait until the page types.
 *
 * The class is environment-neutral (Node smoke + browser Worker).
 */
import { TTY_LAYOUT, TTY_INDEX as I, attachTtyViews } from './tty-layout.mjs';

/* Linux asm-generic termios flag bits (wasm32 musl uses these numbers). */
const ICRNL = 0x00000100;
const IXON = 0x00000400;
const ISIG = 0x00000001;
const ICANON = 0x00000002;
const ECHO = 0x00000008;
const ECHOE = 0x00000010;
const ECHOK = 0x00000020;
const IEXTEN = 0x00008000;
const OPOST = 0x00000001;
const ONLCR = 0x00000004;

const POLLIN = 0x0001;
const POLLOUT = 0x0004;
const POLLERR = 0x0008;

function u16(v) {
	return v & 0xffff;
}

export class SabTty {
	constructor(sab, options = {}) {
		const views = attachTtyViews(sab);
		this.ctrl = views.ctrl;
		this.inRing = views.input;
		this.outRing = views.output;
		this.sab = sab;
		this.decoder = new TextDecoder();
		this.log = options.log || (() => {});
		this.waitMaxMs = options.waitMaxMs ?? 250;

		/* Initial termios matches c6os's termios_reset(): ICRNL|IXON,
		 * OPOST|ONLCR, canonical+echo. */
		this.iflag = ICRNL | IXON;
		this.oflag = OPOST | ONLCR;
		this.lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | IEXTEN | 0x70;

		this.line = [];        // pending canonical bytes (numbers)
		this.rawBytes = [];    // pending raw-mode bytes
		this.eofPending = false;
		this.closed = false;
	}

	/* ---- termios -------------------------------------------------------- */
	setTermios(buf) {
		if (!buf || buf.length < 16) return;
		const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		this.iflag = dv.getUint32(0, true);
		this.oflag = dv.getUint32(4, true);
		this.lflag = dv.getUint32(12, true);
	}

	getTermiosFlags() {
		return { iflag: this.iflag, oflag: this.oflag, lflag: this.lflag };
	}

	windowSize() {
		let cols = Atomics.load(this.ctrl, I.COLS);
		let rows = Atomics.load(this.ctrl, I.ROWS);
		if (!(cols > 0)) cols = 80;
		if (!(rows > 0)) rows = 24;
		return { cols: Math.min(cols, 512), rows: Math.min(rows, 512) };
	}

	setWindowSize(rows, cols) {
		if (rows > 0 && rows <= 512) Atomics.store(this.ctrl, I.ROWS, rows);
		if (cols > 0 && cols <= 512) Atomics.store(this.ctrl, I.COLS, cols);
		Atomics.add(this.ctrl, I.RESIZE_SEQ, 1);
		Atomics.notify(this.ctrl, I.RESIZE_SEQ);
	}

	/* ---- output ring ---------------------------------------------------- */
	write(bytes) {
		if (!bytes || !bytes.length) return 0;
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const free = TTY_LAYOUT.outputCap - (head - tail);
			if (free <= 0) {
				if (Atomics.load(this.ctrl, I.PAGE_CLOSED) === 1) return off;
				Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
				Atomics.wait(this.ctrl, I.OUT_TAIL, tail, this.waitMaxMs);
				continue;
			}
			const n = Math.min(bytes.length - off, free);
			const start = head & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			this.outRing.set(bytes.subarray(off, off + first), start);
			if (n > first) this.outRing.set(bytes.subarray(off + first, off + n), 0);
			Atomics.store(this.ctrl, I.OUT_HEAD, head + n);
			Atomics.notify(this.ctrl, I.OUT_HEAD);
			Atomics.add(this.ctrl, I.GUEST_OUT_BYTES, n);
			off += n;
		}
		return off;
	}

	/* c6_wasm_write path: guest bytes produced inside c6os.  The separate
	 * counters are the honest evidence that the terminal text came from the
	 * guest, not from a page/host echo.  c6os keeps a termios image but its
	 * write path is raw, so the host tty layer applies OPOST|ONLCR (NL ->
	 * CR-NL) exactly like a Linux tty driver. */
	writeGuest(bytes) {
		if (!bytes || !bytes.length) return 0;
		Atomics.add(this.ctrl, I.C6_WRITE_CALLS, 1);
		Atomics.add(this.ctrl, I.C6_WRITE_BYTES, bytes.length);
		let out = bytes;
		if ((this.oflag & OPOST) !== 0 && (this.oflag & ONLCR) !== 0) {
			let extra = 0;
			for (let i = 0; i < bytes.length; i += 1) {
				if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) extra += 1;
			}
			if (extra > 0) {
				out = new Uint8Array(bytes.length + extra);
				let w = 0;
				for (let i = 0; i < bytes.length; i += 1) {
					if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) {
						out[w++] = 0x0d;
					}
					out[w++] = bytes[i];
				}
			}
		}
		return this.write(out);
	}

	/* ---- input ring ----------------------------------------------------- */
	inputPending() {
		const head = Atomics.load(this.ctrl, I.IN_HEAD);
		const tail = Atomics.load(this.ctrl, I.IN_TAIL);
		return Math.max(0, head - tail);
	}

	isClosed() {
		return this.closed ||
			Atomics.load(this.ctrl, I.IN_CLOSED) === 1 ||
			Atomics.load(this.ctrl, I.PAGE_CLOSED) === 1;
	}

	closeInput() {
		this.closed = true;
		Atomics.store(this.ctrl, I.IN_CLOSED, 1);
		Atomics.notify(this.ctrl, I.IN_HEAD);
	}

	/* Copy queued canonical/raw bytes into the kernel buffer. */
	deliver(mem, ptr, len) {
		let n = 0;
		while (n < len) {
			const source = (this.lflag & ICANON) ? this.line : this.rawBytes;
			if (!source.length) break;
			mem[ptr + n] = source.shift() & 0xff;
			n += 1;
		}
		return n;
	}

	hasDeliverable() {
		if (this.lflag & ICANON) {
			return this.eofPending || this.line.some((b) => b === 0x0a || b === 0x04);
		}
		return this.rawBytes.length > 0;
	}

	/* Echo one typed byte (or a short byte string) through the OUT ring. */
	echoBytes(bytes) {
		if ((this.lflag & ECHO) === 0) return;
		Atomics.add(this.ctrl, I.TTY_ECHO_BYTES, bytes.length);
		this.write(Uint8Array.from(bytes));
	}

	processByte(b) {
		const canonical = (this.lflag & ICANON) !== 0;
		if (!canonical) {
			if ((this.lflag & ECHO) !== 0) this.echoBytes([b]);
			this.rawBytes.push(b);
			return;
		}
		if (b === 0x0d) { // CR
			if (this.iflag & ICRNL) b = 0x0a;
		}
		if (b === 0x7f || b === 0x08) { // DEL / BS
			if (this.line.length > 0) {
				this.line.pop();
				if (this.lflag & ECHO) {
					if (this.lflag & ECHOE) this.echoBytes([0x08, 0x20, 0x08]);
					else this.echoBytes([0x08]);
				}
			}
			return;
		}
		if (b === 0x03 && (this.lflag & ISIG)) { // ^C
			this.line = [];
			this.rawBytes = [];
			this.echoBytes([0x5e, 0x43, 0x0d, 0x0a]); // ^C\r\n
			return;
		}
		if (b === 0x04) { // ^D
			if (this.line.length === 0) {
				this.eofPending = true;
				return;
			}
			this.line.push(b); // let the guest read the byte after the line
			return;
		}
		this.line.push(b);
		if (b === 0x0a) {
			if (this.lflag & ECHO) this.echoBytes([0x0d, 0x0a]);
		} else if (this.lflag & ECHO) {
			this.echoBytes([b]);
		}
	}

	/* Consume all bytes currently in the IN ring. */
	drainInputRing() {
		const head = Atomics.load(this.ctrl, I.IN_HEAD);
		const tail = Atomics.load(this.ctrl, I.IN_TAIL);
		let avail = Math.max(0, head - tail);
		if (avail <= 0) return 0;
		avail = Math.min(avail, TTY_LAYOUT.inputCap);
		let start = tail & TTY_LAYOUT.inputMask;
		for (let i = 0; i < avail; i += 1) {
			this.processByte(this.inRing[start]);
			start = (start + 1) & TTY_LAYOUT.inputMask;
		}
		Atomics.store(this.ctrl, I.IN_TAIL, tail + avail);
		Atomics.notify(this.ctrl, I.IN_TAIL);
		Atomics.add(this.ctrl, I.GUEST_IN_BYTES, avail);
		return avail;
	}

	/* c6_wasm_read: block until at least one deliverable byte exists. */
	read(mem, ptr, len) {
		if (!len || !ptr) return 0;
		const want = Math.min(len, 0x10000);
		for (;;) {
			if (this.hasDeliverable()) {
				const n = this.deliver(mem, ptr, want);
				if (n > 0) {
					Atomics.add(this.ctrl, I.READ_CALLS, 1);
					return n;
				}
			}
			if (this.eofPending && this.line.length === 0) {
				this.eofPending = false;
				return 0;
			}
			if (this.isClosed()) {
				/* Page EOF: flush a pending partial line like a real terminal
				 * would at hangup, then report EOF. */
				const n = this.deliver(mem, ptr, want);
				if (n > 0) {
					Atomics.add(this.ctrl, I.READ_CALLS, 1);
					return n;
				}
				return 0;
			}
			this.drainInputRing();
			if (this.hasDeliverable()) continue;
			const head = Atomics.load(this.ctrl, I.IN_HEAD);
			Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
			Atomics.wait(this.ctrl, I.IN_HEAD, head, this.waitMaxMs);
		}
	}

	/* Adapter host-binding alias: write into kernel linear memory directly. */
	readInto(mem, ptr, len) {
		return this.read(mem, ptr, len);
	}

	/* Drain the page's input ring even when the guest is not reading.
	 * Used before/after a non-interactive `sh -c` run so typed keys still
	 * traverse page -> SAB -> c6os TTY host (echo path) and are counted;
	 * the canonical line stays buffered for a future guest read. */
	pumpInput() {
		return this.drainInputRing();
	}

	poll(fd) {
		if (asInt(fd) === 0) {
			if (this.hasDeliverable() || this.inputPending() > 0) return POLLIN;
			return 0;
		}
		return POLLOUT | POLLERR;
	}

	/* poll(2) with a real wait budget.  c6os's legacy poll ignores its own
	 * timeout argument (`(void)a2`) and asks the host for readiness once per
	 * fd; the host is therefore the only place where an idle TUI can sleep
	 * instead of spinning.  Only a poll that watches stdin alone is allowed to
	 * block here (same rule as the c6os browser host worker).  A page write to
	 * the IN ring calls Atomics.notify on IN_HEAD, so input wakes us at once. */
	pollWait(fd, waitMs) {
		const first = this.poll(fd);
		if (first || asInt(fd) !== 0 || !(waitMs > 0)) return first;
		const deadline = Date.now() + waitMs;
		for (;;) {
			this.drainInputRing();
			const ready = this.poll(0);
			if (ready) return ready;
			const left = deadline - Date.now();
			if (left <= 0) return 0;
			const head = Atomics.load(this.ctrl, I.IN_HEAD);
			Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
			Atomics.wait(this.ctrl, I.IN_HEAD, head, Math.min(left, 50));
		}
	}

	/* Called by the page: page has gone away; unblock the worker. */
	pageClosed() {
		Atomics.store(this.ctrl, I.PAGE_CLOSED, 1);
		Atomics.notify(this.ctrl, I.OUT_TAIL);
		Atomics.notify(this.ctrl, I.IN_HEAD);
	}
}

function asInt(v) {
	return typeof v === 'bigint' ? Number(BigInt.asIntN(32, v)) : v | 0;
}

/* ======================================================================== */
/* Node-side helper: push keyboard bytes into the IN ring.                  */
/* ======================================================================== */
export function sabPushInput(ctrl, input, bytes) {
	const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
	let off = 0;
	while (off < data.length) {
		const head = Atomics.load(ctrl, I.IN_HEAD);
		const tail = Atomics.load(ctrl, I.IN_TAIL);
		const free = TTY_LAYOUT.inputCap - (head - tail);
		if (free <= 0) throw new Error('input ring full');
		const n = Math.min(free, data.length - off);
		const start = head & TTY_LAYOUT.inputMask;
		const first = Math.min(n, TTY_LAYOUT.inputCap - start);
		input.set(data.subarray(off, off + first), start);
		if (n > first) input.set(data.subarray(off + first, off + n), 0);
		Atomics.store(ctrl, I.IN_HEAD, head + n);
		Atomics.notify(ctrl, I.IN_HEAD);
		off += n;
	}
	return off;
}
