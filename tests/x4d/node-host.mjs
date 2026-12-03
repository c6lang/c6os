/*
 * node-host.mjs — the Node host bindings for web/adapter.mjs.
 *
 * Only this file differs between Node and the browser Worker.  It supplies:
 *   - a deterministic in-memory TTY (scripted input, captured output);
 *   - image loading from the build-image.mjs output.
 *
 * The adapter itself, the c6os kernel and the x64lang guest are identical.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ImageFs } from '../../web/x64-alpine/web/vfs.mjs';

export function loadImage(dir) {
	const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(dir, manifest.blob || 'image.bin'));
	return { manifest, blob, fs: new ImageFs(manifest, blob) };
}

/**
 * Scripted TTY for the Node smoke.
 *
 * `input` is a byte sequence the "user typed"; reads return it in order and
 * then EOF.  Echo is done the way a canonical tty would: echoed bytes are
 * recorded in `echoBytes` and appended to `chunks` (the page shows them), but
 * they are NOT guest output — they never pass through c6os.
 */
export class MemoryTty {
	constructor(options = {}) {
		this.chunks = [];
		this.echoChunks = [];
		this.echoBytes = 0;
		this.readBytes = 0;
		this.closed = false;
		this.input = options.input
			? (typeof options.input === 'string' ? Buffer.from(options.input, 'utf8') : Buffer.from(options.input))
			: Buffer.alloc(0);
		this.pos = 0;
		this.echo = options.echo !== false;
		this.termios = null;
	}

	read(max) {
		if (this.pos >= this.input.length) return new Uint8Array(0);
		const n = Math.min(max, this.input.length - this.pos);
		const out = this.input.subarray(this.pos, this.pos + n);
		this.pos += n;
		if (this.echo) {
			const echoed = Buffer.from(out);
			this.echoChunks.push(echoed);
			this.echoBytes += echoed.length;
			this.chunks.push(Buffer.from(echoed));
		}
		return new Uint8Array(out);
	}

	noteReadBytes(n) {
		this.readBytes += n;
	}

	write(bytes) {
		this.chunks.push(Buffer.from(bytes));
		return bytes.length;
	}

	setTermios(buf) {
		this.termios = Buffer.from(buf);
	}

	windowSize() {
		return { cols: 80, rows: 24 };
	}

	output() {
		return Buffer.concat(this.chunks);
	}

	guestOutput() {
		return Buffer.concat(this.chunks.filter((c) => !this.echoChunks.includes(c)));
	}
}
