/*
 * node:stream shim.  memfs defines FsReadStream/FsWriteStream with
 * `inherits(Ctor, Readable)` and `Readable.call(this, ...)`; the sync path used
 * by the wasm-linux host never creates such a stream.  These classes only need
 * to exist (and provide a sane API) at module load; they do not fake guest I/O.
 */
import { EventEmitter } from './events-shim.mjs';

export class Readable extends EventEmitter {
	constructor(options) {
		super();
		this.readable = true;
		this.destroyed = false;
		this._options = options || {};
	}

	push(chunk) {
		if (chunk !== null) this.emit('data', chunk);
		else this.emit('end');
		return true;
	}

	pipe(destination) {
		this.on('data', (chunk) => destination.write(chunk));
		this.on('end', () => {
			if (destination && typeof destination.end === 'function') destination.end();
		});
		return destination;
	}

	pause() {
		return this;
	}

	resume() {
		return this;
	}

	destroy(error) {
		this.destroyed = true;
		if (error) this.emit('error', error);
		else this.emit('close');
		return this;
	}

	_read() {}
}

export class Writable extends EventEmitter {
	constructor(options) {
		super();
		this.writable = true;
		this.destroyed = false;
		this._options = options || {};
	}

	write(chunk, encoding, callback) {
		if (typeof encoding === 'function') {
			callback = encoding;
			encoding = undefined;
		}
		if (typeof callback === 'function') queueMicrotask(callback);
		return true;
	}

	end(chunk, encoding, callback) {
		if (typeof chunk === 'function') {
			callback = chunk;
			chunk = undefined;
		}
		if (typeof encoding === 'function') {
			callback = encoding;
			encoding = undefined;
		}
		if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
		this.emit('finish');
		this.emit('close');
		if (typeof callback === 'function') queueMicrotask(callback);
		return this;
	}

	destroy(error) {
		this.destroyed = true;
		this.writable = false;
		if (error) this.emit('error', error);
		else this.emit('close');
		return this;
	}

	_write(chunk, encoding, callback) {
		if (typeof callback === 'function') callback();
	}
}

export class Duplex extends Readable {
	constructor(options) {
		super(options);
		this.writable = true;
	}

	write(chunk, encoding, callback) {
		if (typeof encoding === 'function') {
			callback = encoding;
			encoding = undefined;
		}
		if (typeof callback === 'function') queueMicrotask(callback);
		return true;
	}

	end(chunk, encoding, callback) {
		if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
		this.emit('finish');
		if (typeof callback === 'function') queueMicrotask(callback);
		return this;
	}
}

export default { Readable, Writable, Duplex };
