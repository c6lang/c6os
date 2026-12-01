/*
 * node:events shim.  memfs extends EventEmitter for its watchers/streams; the
 * wasm-linux sync filesystem path never instantiates them, but the class must
 * exist (and behave correctly if something does use it) at module load.
 */
export class EventEmitter {
	constructor() {
		this._events = Object.create(null);
		this._maxListeners = undefined;
	}

	on(name, listener) {
		const list = this._events[name] || (this._events[name] = []);
		list.push(listener);
		return this;
	}

	addListener(name, listener) {
		return this.on(name, listener);
	}

	prependListener(name, listener) {
		const list = this._events[name] || (this._events[name] = []);
		list.unshift(listener);
		return this;
	}

	once(name, listener) {
		const wrapper = (...args) => {
			this.removeListener(name, wrapper);
			listener.apply(this, args);
		};
		wrapper.listener = listener;
		return this.on(name, wrapper);
	}

	prependOnceListener(name, listener) {
		const wrapper = (...args) => {
			this.removeListener(name, wrapper);
			listener.apply(this, args);
		};
		wrapper.listener = listener;
		return this.prependListener(name, wrapper);
	}

	off(name, listener) {
		return this.removeListener(name, listener);
	}

	removeListener(name, listener) {
		const list = this._events[name];
		if (!list) return this;
		for (let index = list.length - 1; index >= 0; index--) {
			if (list[index] === listener || list[index].listener === listener) {
				list.splice(index, 1);
			}
		}
		if (!list.length) delete this._events[name];
		return this;
	}

	removeAllListeners(name) {
		if (name === undefined) this._events = Object.create(null);
		else delete this._events[name];
		return this;
	}

	emit(name, ...args) {
		const list = this._events[name];
		if (!list || !list.length) {
			if (name === 'error') {
				const error = args[0];
				throw error instanceof Error ? error : new Error('Unhandled error event');
			}
			return false;
		}
		for (const listener of list.slice()) listener.apply(this, args);
		return true;
	}

	listeners(name) {
		return (this._events[name] || []).slice();
	}

	rawListeners(name) {
		return (this._events[name] || []).slice();
	}

	listenerCount(name) {
		return (this._events[name] || []).length;
	}

	eventNames() {
		return Object.keys(this._events);
	}

	setMaxListeners(count) {
		this._maxListeners = count;
		return this;
	}

	getMaxListeners() {
		return this._maxListeners === undefined ? 10 : this._maxListeners;
	}
}

export default EventEmitter;
