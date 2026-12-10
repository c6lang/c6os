/*
 * tty-host.mjs — the c6os line discipline (src/termios) plus the worker-side
 * console tty that drives it over the SharedArrayBuffer ring.
 *
 * c6os exposes a real termios image (TCGETS/TCSETS are implemented in
 * abi/wasm-linux/wasm_syscall.c6) but deliberately has no line discipline:
 * `read(2)` on fd 0 calls the host `c6_wasm_read`, `write(2)` calls
 * `c6_wasm_write`.  This file supplies the missing kernel-side pieces as two
 * classes:
 *
 *   LineDiscipline  the policy: canonical input, erase/kill/werase/rprint,
 *                   ECHO family, ICRNL/INLCR/IGNCR, IXON/IXOFF, OPOST family,
 *                   ISIG (VINTR/VQUIT/VSUSP), VEOF/^D, queue limits and flush,
 *                   and the 60-byte x86-64 `struct termios` image.  It owns no
 *                   buffer of its own: `emit()` is the only output hook.
 *
 *   SabTty          extends it with the console's SharedArrayBuffer rings:
 *                   blocking reads that Atomics.wait until the page types,
 *                   backpressure on the OUT ring, and the page's echo
 *                   counters.  This is fd 0/1/2 on the page.
 *
 * A pty slave is the *same discipline* with a different pair of buffers: see
 * PtyDiscipline in vfs.mjs, which only overrides emit() (into the pair's
 * slave->master ring) and the non-blocking read path.  There is exactly one
 * implementation of canonical input/erase/CR->NL/ECHO/^D/ISIG in the tree.
 *
 * Both classes are environment-neutral (Node smoke + browser Worker).
 *
 * Line discipline semantics pinned here (see docs/x64lang-page-pty.md):
 *   - canonical input is delivered WITHOUT waiting for a complete line.  A
 *     real N_TTY withholds a partial line until NL; doing that here would have
 *     to block `read(2)`, and the guest has one thread (an EAGAIN would abort a
 *     busybox ash that expects a blocking tty).  Every byte is therefore
 *     visible to the next read and a line-oriented program simply keeps
 *     reading -- nothing is lost, only delivered earlier.
 *   - ^D (VEOF) on an empty line makes the next read return 0 (EOF); ^D in the
 *     middle of a line completes the partial line (the bytes are already
 *     delivered, so it just cancels the EOF).
 *   - VINTR/VQUIT/VSUSP never reach the reader: with ISIG set they clear the
 *     pending line (unless NOFLSH), echo "^C"/"^\"/"^Z", and raise the signal
 *     through `onSignal` (the adapter routes it to the foreground pgrp).
 */
import { TTY_LAYOUT, TTY_INDEX as I, attachTtyViews } from './tty-layout.mjs';

/* ---- Linux asm-generic termios (the x86-64/asm-generic numbers) --------- */
/* c_iflag */
export const IGNBRK = 0x0001;
export const BRKINT = 0x0002;
export const IGNPAR = 0x0004;
export const INPCK = 0x0010;
export const ISTRIP = 0x0020;
export const INLCR = 0x0040;
export const IGNCR = 0x0080;
export const ICRNL = 0x0100;
export const IXON = 0x0400;
export const IXANY = 0x0800;
export const IXOFF = 0x1000;
export const IMAXBEL = 0x2000;
export const IUTF8 = 0x4000;
/* c_oflag */
export const OPOST = 0x0001;
export const OLCUC = 0x0002;
export const ONLCR = 0x0004;
export const OCRNL = 0x0008;
export const ONOCR = 0x0010;
export const ONLRET = 0x0020;
/* c_lflag */
export const ISIG = 0x0001;
export const ICANON = 0x0002;
export const ECHO = 0x0008;
export const ECHOE = 0x0010;
export const ECHOK = 0x0020;
export const ECHONL = 0x0040;
export const NOFLSH = 0x0080;
export const TOSTOP = 0x0100;
export const ECHOCTL = 0x0200;
export const ECHOPRT = 0x0400;
export const ECHOKE = 0x0800;
export const FLUSHO = 0x1000;
export const PENDIN = 0x2000;
export const IEXTEN = 0x8000;
/* c_cflag (only the bits this driver reports) */
export const CS8 = 0x0030;
export const CREAD = 0x0080;
export const B38400 = 0x000f;

/* c_cc indices (asm-generic; index 7 is the unused VSWTC padding slot). */
export const CC = {
	VINTR: 0, VQUIT: 1, VERASE: 2, VKILL: 3, VEOF: 4, VTIME: 5, VMIN: 6,
	VSWTC: 7, VSTART: 8, VSTOP: 9, VSUSP: 10, VEOL: 11, VREPRINT: 12,
	VDISCARD: 13, VWERASE: 14, VLNEXT: 15, VEOL2: 16,
};
/* _POSIX_VDISABLE: a c_cc entry of 0 disables that special character. */
const VDASH = 0;

/* x86-64 glibc `struct termios`: 4 x u32 + c_line + c_cc[32] + pad + speeds. */
export const TERMIOS_BYTES = 60;
const TERMIOS_CC_OFF = 17;

const POLLIN = 0x0001;
const POLLOUT = 0x0004;
const POLLERR = 0x0008;

/* x86-64 signal numbers the line discipline can generate (ISIG). */
export const SIGINT = 2;
export const SIGQUIT = 3;
export const SIGKILL = 9;
export const SIGHUP = 1;
export const SIGTSTP = 20;
export const SIGWINCH = 28;
export const SIGCONT = 18;
/* The host read/poll wait was aborted by a pending signal (Linux EINTR).  A
 * blocking guest read returns this to the lifted runtime, which owns the
 * handler/-EINTR/SA_RESTART decision; the tty driver never invents one. */
const EINTR = -4;

/* The kernel's own termios_reset() default (wasm_syscall.c6:597): a
 * "line terminal" -- ICRNL|IXON, OPOST|ONLCR, canonical+echo.  0x70 is
 * ECHOE|ECHOK|ECHONL, which the kernel sets too, so TCGETS on the console and
 * on a pty pair agree before anybody calls TCSETS. */
const DEFAULT_IFLAG = ICRNL | IXON;
const DEFAULT_OFLAG = OPOST | ONLCR;
const DEFAULT_LFLAG = ISIG | ICANON | ECHO | IEXTEN | 0x70;
const DEFAULT_CFLAG = CS8 | CREAD | B38400;

function u16(v) {
	return v & 0xffff;
}

/**
 * The line discipline (everything a terminal driver does that is not the
 * device).  Subclasses provide `emit(bytes)` for output -- echo and, for the
 * slave side of a pty, the program's own bytes.
 */
export class LineDiscipline {
	constructor(options = {}) {
		this.log = options.log || (() => {});
		this.cc = new Uint8Array(32);
		/* A device may own a different pre-TCSETS default.  The console keeps
		 * the c6os kernel's own value (so TCGETS agrees with the kernel row);
		 * a pty pair is ours alone and uses Linux's `tty_std_termios` lflag,
		 * which includes ECHOCTL|ECHOKE (see PtyDiscipline in vfs.mjs). */
		this.defaultLflag = options.defaultLflag ?? DEFAULT_LFLAG;
		this.resetTermios();

		this.line = [];        // pending canonical bytes (numbers)
		this.rawBytes = [];    // pending raw-mode bytes
		this.eofPending = false;
		this.closed = false;

		/* Canonical queue limit.  Linux's N_TTY buffer is 4096 bytes and it
		 * discards further input (beeping when ECHO is on); a guest that
		 * never reads must not grow host memory without bound. */
		this.lineLimit = options.lineLimit ?? 4096;
		this.droppedInput = 0;
		this.flushCount = 0;
		this.quotedNext = false;   // VLNEXT (IEXTEN)

		/* ISIG delivery hook.  The adapter sets `tty.onSignal` to a function
		 * that turns VINTR into SIGINT for the terminal's foreground process
		 * group (docs/x64lang-signal-engine-design.md).  A host without such
		 * a hook keeps the old behaviour: the line is cleared and ^C echoed,
		 * but no signal is invented. */
		this.onSignal = typeof options.onSignal === 'function' ? options.onSignal : null;
		this.signalRaises = 0;   // VINTR/VQUIT bytes that asked for a signal
		this.lastSignal = 0;
		/* Optional: the adapter installs this only when the guest runtime can
		 * actually consume a signal (it imports env.__x64_host_signal_take).
		 * While it answers true, a blocking read/poll wait is interruptible and
		 * reports EINTR.  Without it the old blocking behaviour is unchanged. */
		this.shouldInterrupt = typeof options.shouldInterrupt === 'function'
			? options.shouldInterrupt : null;
	}

	/* ---- termios -------------------------------------------------------- */

	/** Linux's default terminal settings (the kernel's termios_reset). */
	resetTermios() {
		this.iflag = DEFAULT_IFLAG;
		this.oflag = DEFAULT_OFLAG;
		this.cflag = DEFAULT_CFLAG;
		this.lflag = this.defaultLflag;
		this.cc.fill(0);
		this.cc[CC.VINTR] = 0x03;
		this.cc[CC.VQUIT] = 0x1c;
		this.cc[CC.VERASE] = 0x7f;
		this.cc[CC.VKILL] = 0x15;
		this.cc[CC.VEOF] = 0x04;
		this.cc[CC.VMIN] = 1;
		this.cc[CC.VTIME] = 0;
		this.cc[CC.VSTART] = 0x11;
		this.cc[CC.VSTOP] = 0x13;
		this.cc[CC.VSUSP] = 0x1a;
		this.cc[CC.VREPRINT] = 0x12;
		this.cc[CC.VDISCARD] = 0x0f;
		this.cc[CC.VWERASE] = 0x17;
		this.cc[CC.VLNEXT] = 0x16;
	}

	/* The console path historically passed a buffer with only the three flag
	 * words meaningful (the adapter's TCSETS slice is 60 bytes, the kernel's
	 * image is 60 bytes).  Keep accepting both: flags always, c_cc when the
	 * buffer is long enough. */
	setTermios(buf) {
		if (!buf || buf.length < 16) return;
		const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		/* Bytes already typed live in the queue the *current* ICANON bit
		 * selects (line vs rawBytes, see pendingQueue()), so an ICANON
		 * change while input is pending would strand those bytes in the
		 * queue the next read never looks at -- e.g. a terminal that is
		 * in raw mode for the moment the page types a line and is back in
		 * canonical mode before the reader arrives: the read then blocks
		 * for ever and the line is later consumed as a *command* by
		 * whatever reader comes next.  Move the older queue in front of
		 * the newer one on the switch, the way n_tty's single read buffer
		 * never has to make this choice at all. */
		const wasCanonical = this.isCanonical();
		this.iflag = dv.getUint32(0, true);
		this.oflag = dv.getUint32(4, true);
		if (buf.length >= 12) this.cflag = dv.getUint32(8, true);
		this.lflag = dv.getUint32(12, true);
		if (buf.length >= TERMIOS_BYTES) {
			for (let i = 0; i < 32; i += 1) this.cc[i] = buf[TERMIOS_CC_OFF + i];
		}
		if (wasCanonical !== this.isCanonical()) {
			if (this.isCanonical()) {
				if (this.rawBytes.length) {
					/* The queue was filled under raw mode, so it never got
					 * the canonical CR/NL mapping below (processByte applies
					 * it after the ICANON test).  A pending CR has to become
					 * the NL the canonical reader waits for, or `read` still
					 * blocks on a line that arrived before the flip. */
					const moved = [];
					for (const b of this.rawBytes) {
						if (b === 0x0d) {
							if ((this.iflag & IGNCR) !== 0) continue;
							moved.push((this.iflag & ICRNL) !== 0 ? 0x0a : b);
							continue;
						}
						moved.push((b === 0x0a && (this.iflag & INLCR) !== 0) ? 0x0d : b);
					}
					this.line = moved.concat(this.line);
					this.rawBytes = [];
				}
			} else if (this.line.length) {
				this.rawBytes = this.line.concat(this.rawBytes);
				this.line = [];
			}
		}
	}

	getTermiosFlags() {
		return { iflag: this.iflag, oflag: this.oflag, lflag: this.lflag };
	}

	/** TCGETS image: the live flags, this pair's c_cc, and Linux speeds. */
	getTermiosImage() {
		const out = new Uint8Array(TERMIOS_BYTES);
		const dv = new DataView(out.buffer);
		dv.setUint32(0, this.iflag >>> 0, true);
		dv.setUint32(4, this.oflag >>> 0, true);
		dv.setUint32(8, this.cflag >>> 0, true);
		dv.setUint32(12, this.lflag >>> 0, true);
		out[16] = 0;                                  /* c_line = N_TTY */
		for (let i = 0; i < 32; i += 1) out[TERMIOS_CC_OFF + i] = this.cc[i];
		dv.setUint32(49, B38400, true);               /* c_ispeed */
		dv.setUint32(53, B38400, true);               /* c_ospeed */
		return out;
	}

	/** TCSETS image: flags plus c_cc, so raw mode survives a round trip. */
	setTermiosImage(bytes) {
		if (!bytes || bytes.length < 16) return false;
		this.setTermios(bytes);
		return true;
	}

	/* ---- output transform: OPOST family -------------------------------- */

	/**
	 * Apply c_oflag to program output (writeGuest).  Only the bits with a
	 * meaning outside a real UART are implemented: OPOST gates the group,
	 * ONLCR maps NL->CR-NL, OCRNL maps CR->NL, ONOCR suppresses a CR in
	 * column 0 and ONLRET clears the column counter on CR.
	 */
	mapOutput(bytes) {
		if (!bytes || !bytes.length) return bytes;
		if ((this.oflag & OPOST) === 0) return bytes;
		const onlcr = (this.oflag & ONLCR) !== 0;
		const ocrnl = (this.oflag & OCRNL) !== 0;
		const onocr = (this.oflag & ONOCR) !== 0;
		const onlret = (this.oflag & ONLRET) !== 0;
		if (!onlcr && !ocrnl && !onocr && !onlret) return bytes;
		let col = 0;
		let extra = 0;
		for (let i = 0; i < bytes.length; i += 1) {
			const b = bytes[i];
			if (b === 0x0a) {
				if (onlcr && (i === 0 || bytes[i - 1] !== 0x0d)) extra += 1;
				if (!onlret) col = 0;
			} else if (b === 0x0d) {
				if (ocrnl) { /* one byte for one byte */ }
				if (onocr && col === 0) extra -= 1;
				col = 0;
			} else {
				col += 1;
			}
		}
		if (extra === 0 && !ocrnl) return bytes;
		const out = new Uint8Array(bytes.length + Math.max(0, extra));
		let w = 0;
		col = 0;
		for (let i = 0; i < bytes.length; i += 1) {
			let b = bytes[i];
			if (b === 0x0d) {
				if (onocr && col === 0) { col = 0; continue; }
				if (ocrnl) b = 0x0a;
				if (b === 0x0a && onlcr) {
					/* OCRNL turned the CR into an NL: ONLCR applies to it. */
					out[w++] = 0x0d;
				}
				out[w++] = b;
				col = 0;
				continue;
			}
			if (b === 0x0a) {
				if (onlcr) out[w++] = 0x0d;
				out[w++] = b;
				col = 0;
				continue;
			}
			out[w++] = b;
			col += 1;
		}
		return w === out.length ? out : out.subarray(0, w);
	}

	/* ---- input transform + editing ------------------------------------- */

	/* Ask the host to raise `sig`.  Returns true when a hook accepted it. */
	raiseSignal(sig) {
		this.signalRaises += 1;
		this.lastSignal = sig | 0;
		if (typeof this.onSignal !== 'function') return false;
		try {
			this.onSignal(sig | 0);
			return true;
		} catch (err) {
			this.log(`[tty] signal ${sig} hook failed: ${err && err.message}`);
			return false;
		}
	}

	/** Output hook: subclasses push bytes at the terminal. */
	emit(bytes) {
		return bytes && bytes.length ? bytes.length : 0;
	}

	/* Echo one typed byte (or a short byte string). */
	echoBytes(bytes) {
		if ((this.lflag & ECHO) === 0) return;
		this.emit(Uint8Array.from(bytes));
	}

	/** Echo one input byte, honouring ECHOCTL/ECHOPRT for control chars. */
	echoByte(b) {
		if ((this.lflag & ECHO) === 0) return;
		const ctl = b < 0x20 || b === 0x7f;
		const plain = b === 0x0a || b === 0x09 || b === 0x0d;
		if (ctl && !plain && (this.lflag & ECHOCTL) !== 0) {
			const shown = b === 0x7f ? 0x3f /* '?' for DEL, like Linux */ : (b ^ 0x40);
			this.emit(Uint8Array.from([0x5e /* ^ */, shown]));
			return;
		}
		this.emit(Uint8Array.from([b]));
	}

	specialChar(index) {
		const c = this.cc[index];
		return c === VDASH ? -1 : c;
	}

	/* ISIG: VINTR/VQUIT/VSUSP.  Returns true when the byte was consumed. */
	handleSignalChar(b) {
		if ((this.lflag & ISIG) === 0) return false;
		let sig = 0;
		let shown = 0;
		if (b === this.specialChar(CC.VINTR)) { sig = SIGINT; shown = 0x43; }
		else if (b === this.specialChar(CC.VQUIT)) { sig = SIGQUIT; shown = 0x5c; }
		else if (b === this.specialChar(CC.VSUSP)) { sig = SIGTSTP; shown = 0x5a; }
		else return false;
		/* Linux: the foreground group is signalled and the pending line is
		 * discarded unless NOFLSH (the queues are *not* flushed for SIGINT
		 * with NOFLSH). */
		if ((this.lflag & NOFLSH) === 0) this.flushInput();
		if ((this.lflag & ECHO) !== 0) this.emit(Uint8Array.from([0x5e, shown, 0x0d, 0x0a]));
		this.raiseSignal(sig);
		return true;
	}

	processByte(b) {
		b &= 0xff;
		if ((this.iflag & ISTRIP) !== 0) b &= 0x7f;

		/* IXON software flow control: VSTOP/VSTART act in canonical and raw
		 * mode (Linux checks them before ICANON).  A VSTOP byte swallows the
		 * following input until VSTART; it is never delivered. */
		if ((this.iflag & IXON) !== 0) {
			const vstop = this.specialChar(CC.VSTOP);
			const vstart = this.specialChar(CC.VSTART);
			if (b === vstop) { this.stopped = true; return; }
			if (b === vstart) { this.stopped = false; return; }
			if (this.stopped) return;
		}

		if (this.handleSignalChar(b)) return;

		/* VLNEXT (IEXTEN): the next byte is delivered literally, even if it
		 * is a special character. */
		if ((this.lflag & IEXTEN) !== 0 && (this.lflag & ICANON) !== 0) {
			const vlnext = this.specialChar(CC.VLNEXT);
			if (this.quotedNext) {
				this.quotedNext = false;
				if (this.lflag & ECHO) this.echoByte(b);
				this.pushByte(b);
				return;
			}
			if (b === vlnext) {
				this.quotedNext = true;
				if (this.lflag & ECHO) this.echoBytes([0x5e, 0x0a]);
				return;
			}
		}

		if ((this.lflag & ICANON) === 0) {
			/* Raw mode: no editing, no ICRNL/INLCR; the reader gets exactly
			 * what was typed (subject to ISIG above). */
			if ((this.lflag & ECHO) !== 0) this.echoByte(b);
			this.pushRaw(b);
			return;
		}

		/* Input CR/NL mapping (canonical only; IGNCR wins over INLCR). */
		if (b === 0x0d) {
			if ((this.iflag & IGNCR) !== 0) return;
			if ((this.iflag & ICRNL) !== 0) b = 0x0a;
		} else if (b === 0x0a && (this.iflag & INLCR) !== 0) {
			b = 0x0d;
		}

		const verase = this.specialChar(CC.VERASE);
		if (b === verase || b === 0x08) {
			this.eraseChar();
			return;
		}
		const vkill = this.specialChar(CC.VKILL);
		if (b === vkill) {
			this.killLine();
			return;
		}
		if ((this.lflag & IEXTEN) !== 0) {
			const vwerase = this.specialChar(CC.VWERASE);
			if (b === vwerase) { this.wordErase(); return; }
			const vreprint = this.specialChar(CC.VREPRINT);
			if (b === vreprint) { this.reprint(); return; }
		}
		if (b === this.specialChar(CC.VEOF)) {
			if (this.line.length === 0) {
				this.eofPending = true;
			} else {
				/* ^D mid-line completes the partial line: it is already
				 * deliverable, so only a pending EOF has to be cancelled. */
				this.eofPending = false;
			}
			return;
		}
		if (b === this.specialChar(CC.VEOL) || b === this.specialChar(CC.VEOL2)) {
			if (this.specialChar(CC.VEOL) >= 0 || this.specialChar(CC.VEOL2) >= 0) {
				this.completeLine(b);
				return;
			}
		}
		this.pushByte(b);
		if (b === 0x0a) {
			this.echoNewline();
		} else {
			this.echoByte(b);
		}
	}

	echoNewline() {
		if ((this.lflag & ECHO) !== 0) this.echoBytes([0x0d, 0x0a]);
		else if ((this.lflag & ECHONL) !== 0) this.echoBytes([0x0d, 0x0a]);
	}

	pushByte(b) {
		if (this.line.length >= this.lineLimit) {
			this.droppedInput += 1;
			if ((this.lflag & ECHO) !== 0) this.emit(Uint8Array.from([0x07])); /* BEL */
			return;
		}
		this.line.push(b & 0xff);
	}

	pushRaw(b) {
		if (this.rawBytes.length >= this.lineLimit) {
			this.droppedInput += 1;
			return;
		}
		this.rawBytes.push(b & 0xff);
	}

	completeLine(b) {
		this.pushByte(b);
		this.echoNewline();
	}

	eraseChar() {
		if (this.line.length === 0) return;
		this.line.pop();
		if ((this.lflag & ECHO) === 0) return;
		if ((this.lflag & ECHOE) !== 0) this.echoBytes([0x08, 0x20, 0x08]);
		else this.echoBytes([0x08]);
	}

	killLine() {
		const n = this.line.length;
		this.line = [];
		if ((this.lflag & ECHO) === 0) return;
		if ((this.lflag & ECHOKE) !== 0 && (this.lflag & ECHOE) !== 0) {
			for (let i = 0; i < n; i += 1) this.echoBytes([0x08, 0x20, 0x08]);
		} else if ((this.lflag & ECHOK) !== 0) {
			this.echoNewline();
		}
	}

	wordErase() {
		/* Linux: delete trailing blanks, then the word, then the blanks. */
		while (this.line.length > 0 && (this.line[this.line.length - 1] === 0x20 ||
			this.line[this.line.length - 1] === 0x09)) {
			this.eraseChar();
		}
		while (this.line.length > 0 && this.line[this.line.length - 1] !== 0x20 &&
			this.line[this.line.length - 1] !== 0x09 && this.line[this.line.length - 1] !== 0x0a) {
			this.eraseChar();
		}
	}

	reprint() {
		if ((this.lflag & ECHO) === 0) return;
		this.echoNewline();
		const copy = this.line.slice();
		for (const b of copy) this.echoByte(b);
	}

	/* ---- reads ---------------------------------------------------------- */

	isCanonical() { return (this.lflag & ICANON) !== 0; }

	pendingQueue() { return this.isCanonical() ? this.line : this.rawBytes; }

	/** Bytes a read(2) could deliver right now (TIOCINQ/FIONREAD). */
	pendingInput() {
		return this.pendingQueue().length;
	}

	/* Copy queued canonical/raw bytes into the kernel buffer. */
	deliver(mem, ptr, len) {
		const source = this.pendingQueue();
		let n = 0;
		while (n < len) {
			if (!source.length) break;
			mem[ptr + n] = source.shift() & 0xff;
			n += 1;
		}
		return n;
	}

	hasDeliverable() {
		if (this.isCanonical()) {
			return this.eofPending || this.line.some((b) => b === 0x0a || b === 0x04);
		}
		return this.rawBytes.length > 0;
	}

	/** True when a read(2) would return without blocking (line discipline). */
	readableNow() {
		return this.pendingInput() > 0 || this.eofPending;
	}

	/** Drop queued input (TCIFLUSH, TCSETSF, ISIG, hangup). */
	flushInput() {
		this.line = [];
		this.rawBytes = [];
		this.eofPending = false;
		this.quotedNext = false;
		this.flushCount += 1;
	}

	/**
	 * TCFLSH: queue is 'if' (input), 'of' (output) or 'io'.  The input half is
	 * the discipline; the output half belongs to the device (vfs drops the
	 * pair's ring for it).
	 */
	flushQueue(queue) {
		if (queue === 'if' || queue === 'io') this.flushInput();
		return true;
	}

	/** Take everything currently buffered as one array (hangup flush path). */
	takePending() {
		const out = this.pendingQueue().slice();
		this.flushInput();
		return out;
	}
}

export class SabTty extends LineDiscipline {
	constructor(sab, options = {}) {
		super(options);
		const views = attachTtyViews(sab);
		this.ctrl = views.ctrl;
		this.inRing = views.input;
		this.outRing = views.output;
		this.sab = sab;
		this.decoder = new TextDecoder();
		this.waitMaxMs = options.waitMaxMs ?? 250;
		/* Set by the Worker: "bytes just became available in the OUT ring".
		 * The page's drain is driven by this (a postMessage task), not by a
		 * timer, because Chromium throttles page timers to 1/s and then to
		 * 1/min in a hidden tab and stops them entirely in a frozen one --
		 * while message tasks still run whenever the page runs at all. */
		this.onOutput = typeof options.onOutput === 'function' ? options.onOutput : null;
	}

	/* Bump the Worker liveness counter.  The page's stall watchdog uses it to
	 * tell "the guest is busy" from "nothing is running any more". */
	beat() {
		try { Atomics.add(this.ctrl, I.WORKER_BEAT, 1); } catch { /* no SAB */ }
	}

	/* Tell the page once that the OUT ring has bytes.  The OUT_NOTIFY word is
	 * the in-flight flag: it is cleared by the page *before* it reads
	 * OUT_HEAD/OUT_TAIL, so a write that races a drain always re-posts and no
	 * wakeup is ever lost.  Without the flag a guest writing in a tight loop
	 * would post one message per write and swamp the page's task queue. */
	_notifyOut() {
		this.beat();
		if (typeof this.onOutput !== 'function') return;
		try {
			if (Atomics.load(this.ctrl, I.OUT_NOTIFY) !== 0) return;
			Atomics.store(this.ctrl, I.OUT_NOTIFY, 1);
			this.onOutput();
		} catch { /* a failed notification must never break the tty */ }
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

	/* Echo goes through here (LineDiscipline.emit). */
	emit(bytes) {
		if (!bytes || !bytes.length) return 0;
		Atomics.add(this.ctrl, I.TTY_ECHO_BYTES, bytes.length);
		return this.write(bytes);
	}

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
			/* Wake the page's drain without a timer (see _notifyOut). */
			this._notifyOut();
			off += n;
		}
		return off;
	}

	/* c6_wasm_write path: guest bytes produced inside c6os.  The separate
	 * counters are the honest evidence that the terminal text came from the
	 * guest, not from a page/host echo.  c6os keeps a termios image but its
	 * write path is raw, so the host tty layer applies the OPOST family
	 * exactly like a Linux tty driver. */
	writeGuest(bytes) {
		if (!bytes || !bytes.length) return 0;
		Atomics.add(this.ctrl, I.C6_WRITE_CALLS, 1);
		Atomics.add(this.ctrl, I.C6_WRITE_BYTES, bytes.length);
		return this.write(this.mapOutput(bytes));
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
			if (this.shouldInterrupt && this.shouldInterrupt()) return EINTR;
			/* The one place a Worker running a wasm guest gives control back
			 * while the guest waits for input: the page's optional hook runs
			 * out-of-band work here (the host-directory mount command, see
			 * hostdir-fs.mjs).  It must never break the tty. */
			this.beat();
			if (this.onIdle) {
				try { this.onIdle(); } catch { /* ignore a hook failure */ }
			}
			const head = Atomics.load(this.ctrl, I.IN_HEAD);
			Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
			Atomics.wait(this.ctrl, I.IN_HEAD, head, this.waitMaxMs);
		}
	}

	/* Adapter host-binding alias: write into kernel linear memory directly. */
	readInto(mem, ptr, len) {
		return this.read(mem, ptr, len);
	}

	/* ---- raw side of the keyboard ring ----------------------------------
	 * A host that owns its own line discipline consumes the page's bytes
	 * *before* SabTty's canonical transform: the default boot's shell runs on
	 * a pty slave (adapter.mjs `_installConsolePty`), and that pair's
	 * PtyDiscipline is the only line discipline that may see the keys --
	 * running them through this one as well would apply ICRNL/ECHO/ISIG
	 * twice (two echoes, two signals).  `takeRawInput` moves bytes out of the
	 * IN ring untouched; `waitRawInput` is the same wait `read` does, minus
	 * the delivery, so a bridged reader still yields the page's frame slot
	 * through `onIdle`. */
	takeRawInput(dst, off, len) {
		if (!(len > 0) || !dst) return 0;
		const head = Atomics.load(this.ctrl, I.IN_HEAD);
		const tail = Atomics.load(this.ctrl, I.IN_TAIL);
		const avail = Math.min(Math.max(0, head - tail), TTY_LAYOUT.inputCap);
		if (avail <= 0) return 0;
		const n = Math.min(avail, len | 0);
		const start = tail & TTY_LAYOUT.inputMask;
		const first = Math.min(n, TTY_LAYOUT.inputCap - start);
		dst.set(this.inRing.subarray(start, start + first), off | 0);
		if (n > first) dst.set(this.inRing.subarray(0, n - first), (off | 0) + first);
		Atomics.store(this.ctrl, I.IN_TAIL, tail + n);
		Atomics.notify(this.ctrl, I.IN_TAIL);
		Atomics.add(this.ctrl, I.GUEST_IN_BYTES, n);
		return n;
	}

	/* Block until the IN ring has bytes (or the budget runs out).  Same
	 * wakeup discipline as read/pollWait: the page's write notifies IN_HEAD,
	 * and each idle turn calls `onIdle` (the Worker's host-control pump). */
	waitRawInput(waitMs) {
		if (this.inputPending() > 0) return true;
		if (!(waitMs > 0)) return false;
		const deadline = Date.now() + waitMs;
		for (;;) {
			if (this.inputPending() > 0) return true;
			if (this.isClosed()) return false;
			if (this.shouldInterrupt && this.shouldInterrupt()) return false;
			this.beat();
			if (this.onIdle) {
				try { this.onIdle(); } catch { /* a hook failure must not break the tty */ }
			}
			const left = deadline - Date.now();
			if (left <= 0) return this.inputPending() > 0;
			const head = Atomics.load(this.ctrl, I.IN_HEAD);
			Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
			Atomics.wait(this.ctrl, I.IN_HEAD, head, Math.min(left, this.waitMaxMs));
		}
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
			if (this.shouldInterrupt && this.shouldInterrupt()) return 0;
			this.beat();
			if (this.onIdle) {
				try { this.onIdle(); } catch { /* ignore a hook failure */ }
			}
			const left = deadline - Date.now();
			if (left <= 0) return 0;
			const head = Atomics.load(this.ctrl, I.IN_HEAD);
			Atomics.add(this.ctrl, I.WAIT_CALLS, 1);
			/* Wait for the caller's whole remaining budget (capped): the
			 * guest's own poll timeout is the natural wakeup rate, and a
			 * 50 ms cap here only doubled the idle wakeups without making
			 * anything faster -- input arrival notifies IN_HEAD directly. */
			Atomics.wait(this.ctrl, I.IN_HEAD, head, Math.min(left, this.waitMaxMs));
		}
	}

	/* Called by the page: page has gone away; unblock the worker. */
	pageClosed() {
		Atomics.store(this.ctrl, I.PAGE_CLOSED, 1);
		Atomics.notify(this.ctrl, I.OUT_TAIL);
		Atomics.notify(this.ctrl, I.IN_HEAD);
	}

	/* ---- input ring draining ------------------------------------------- */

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

	/* ---- pre-emptive VINTR check ----------------------------------------
	 * The page writes keys into the SAB ring from another thread while the
	 * worker is inside wasm running a child process (a fork child runs
	 * synchronously inside the parent's wait4).  The normal drain cannot run
	 * there, so the adapter peeks the ring at the child's syscall boundary.
	 *
	 * `peekInterrupt()` is read-only: it reports whether an unconsumed 0x03
	 * is queued and ISIG is set.  `takeInterrupt()` then consumes the bytes
	 * up to and including that ^C through the same line discipline as the
	 * normal drain (so the edited line is cleared, ^C is echoed once, and
	 * exactly one signal is raised); bytes typed before it are still
	 * delivered to a later guest read normally.  Only IN_TAIL advances, so
	 * this cannot race with the page appending at IN_HEAD. */
	peekInterrupt() {
		if ((this.lflag & ISIG) === 0) return false;
		const head = Atomics.load(this.ctrl, I.IN_HEAD);
		const tail = Atomics.load(this.ctrl, I.IN_TAIL);
		let avail = Math.max(0, head - tail);
		if (avail <= 0) return false;
		avail = Math.min(avail, TTY_LAYOUT.inputCap);
		let at = tail & TTY_LAYOUT.inputMask;
		for (let i = 0; i < avail; i += 1) {
			if (this.inRing[at] === 0x03) return true;
			at = (at + 1) & TTY_LAYOUT.inputMask;
		}
		return false;
	}

	takeInterrupt() {
		if ((this.lflag & ISIG) === 0) return false;
		if (!this.peekInterrupt()) return false;
		const head = Atomics.load(this.ctrl, I.IN_HEAD);
		const tail = Atomics.load(this.ctrl, I.IN_TAIL);
		const avail = Math.min(Math.max(0, head - tail), TTY_LAYOUT.inputCap);
		let at = tail & TTY_LAYOUT.inputMask;
		let used = 0;
		for (let i = 0; i < avail; i += 1) {
			const b = this.inRing[at];
			at = (at + 1) & TTY_LAYOUT.inputMask;
			used += 1;
			this.processByte(b);
			if (b === 0x03) break;
		}
		if (used > 0) {
			Atomics.store(this.ctrl, I.IN_TAIL, tail + used);
			Atomics.notify(this.ctrl, I.IN_TAIL);
			Atomics.add(this.ctrl, I.GUEST_IN_BYTES, used);
		}
		return true;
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
