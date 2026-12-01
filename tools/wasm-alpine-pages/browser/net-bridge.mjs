/*
 * Synchronous network bridge for the Alpine TTY worker.
 *
 * linux-host.mjs calls `options.net` from inside the guest's blocking syscalls
 * (read/write/connect/poll), so every method here must be synchronous.  The
 * actual network I/O lives in a nested classic Worker (net-worker.js), which
 * owns the WebSocket relay and the DoH fetches.  The two threads share one
 * SharedArrayBuffer command slot:
 *
 *   this thread (blocked in Atomics.wait)  --seq/kind/args/req-->  net-worker
 *   this thread (wakes)                    <--ack/ret/aux/res---  net-worker
 *
 * Nothing here fabricates a network result: a command that never gets an
 * answer returns -ETIMEDOUT, and every errno is the one the worker produced.
 */

/* Keep these in sync with net-worker.js. */
export const NET_CMD = Object.freeze({
  SOCKET: 1, CONNECT: 2, SEND: 3, RECV: 4, SENDTO: 5, RECVFROM: 6,
  CLOSE: 7, GETSOCKOPT: 8, POLL: 9, STATS: 10, ICMP: 11,
});

export const NET_LAYOUT = Object.freeze({
  SEQ: 0, ACK: 1, KIND: 2, REQ_LEN: 3, RET: 4, RES_LEN: 5,
  AUX0: 6, AUX1: 7, AUX2: 8, AUX3: 9, ARG0: 10, READY: 18,
  REQ_OFF: 128,
  REQ_CAP: 64 * 1024,
  RES_CAP: 256 * 1024,
});

export const NET_SAB_SIZE = NET_LAYOUT.REQ_OFF + NET_LAYOUT.REQ_CAP + NET_LAYOUT.RES_CAP;

const E = Object.freeze({ ETIMEDOUT: -110, EIO: -5, EOPNOTSUPP: -95 });

/* One RPC round trip must never park the guest forever. */
const RPC_GRACE_MS = 15000;

/*
 * base64 is the wire form for the (tiny) ICMP reply packet: the SAB result
 * area is a byte blob and the worker already speaks JSON for this command.
 */
function base64Of(bytes) {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}
	return btoa(text);
}

function base64Bytes(value) {
	if (typeof value !== 'string' || !value) return new Uint8Array(0);
	const raw = atob(value);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

/*
 * Strip an IPv4 header if the caller handed us a whole packet (a raw ICMP
 * socket read may or may not include it); the ICMP message starts after the
 * IHL word when version==4 and protocol==1.
 */
function icmpMessageOf(bytes) {
	if (bytes.length >= 20 && (bytes[0] >> 4) === 4 && bytes[9] === 1) {
		const ihl = (bytes[0] & 0x0f) * 4;
		if (ihl >= 20 && ihl <= bytes.length) return bytes.subarray(ihl);
	}
	return bytes;
}

/** ICMP header id/seq of an echo request, or 0/0 for anything else. */
function icmpEchoFields(icmp) {
	if (icmp.length >= 8 && icmp[0] === 8) {
		return { id: (icmp[4] << 8) | icmp[5], seq: (icmp[6] << 8) | icmp[7] };
	}
	return { id: 0, seq: 0 };
}

/**
 * Create the bridge and start its worker.
 *
 * The handshake is asynchronous on purpose: Chromium finishes starting a
 * nested worker from its parent's event loop, so the parent must not park in
 * Atomics.wait() directly after `new Worker()` or the child never comes up.
 * Awaiting here yields long enough for the child to run; once it is ready,
 * every later call may block in Atomics.wait() as the guest does.
 *
 * @param {object} options
 * @param {string|URL} options.workerUrl net-worker bundle URL (must carry the
 *   asset version so a deploy cannot pair a stale worker with a fresh page)
 * @param {{relayUrl?: string, dohEndpoints?: string[]}} [options.config]
 * @param {number} [options.readyTimeoutMs] how long the guest start may wait
 *   for the worker handshake; a short bound keeps the TTY usable if the
 *   nested worker is blocked by the host
 * @returns {Promise<{net: object|null, ready: boolean, error: string,
 *            sab: SharedArrayBuffer, workerUrl: string,
 *            terminate: () => void, stats: () => object|null}>}
 */
export async function createNetBridge(options = {}) {
	const workerUrl = String(options.workerUrl || '');
	const readyTimeoutMs = Number.isFinite(options.readyTimeoutMs)
		? Math.max(0, options.readyTimeoutMs)
		: 2000;
	const sab = new SharedArrayBuffer(NET_SAB_SIZE);
	const ctrl = new Int32Array(sab, 0, 32);
	const reqArea = new Uint8Array(sab, NET_LAYOUT.REQ_OFF, NET_LAYOUT.REQ_CAP);
	const resArea = new Uint8Array(
		sab, NET_LAYOUT.REQ_OFF + NET_LAYOUT.REQ_CAP, NET_LAYOUT.RES_CAP
	);
	let seq = 0;
	let worker = null;
	let dead = false;
	let lastError = '';

	if (typeof Worker !== 'function') {
		return {
			net: null, ready: false, error: 'Worker unavailable', sab,
			workerUrl, terminate() {}, stats: () => null,
		};
	}

	try {
		worker = new Worker(workerUrl, { name: 'wasm-alpine-net' });
	} catch (error) {
		return {
			net: null, ready: false, error: `net worker: ${error?.message ?? error}`, sab,
			workerUrl, terminate() {}, stats: () => null,
		};
	}

	worker.addEventListener('message', (event) => {
		const msg = event.data || {};
		if (msg.type === 'b2-net-fatal') lastError = String(msg.error || 'net worker failed');
	});
	worker.addEventListener('error', (event) => {
		lastError = String(event?.message || 'net worker error');
	});
	worker.postMessage({
		type: 'b2-net-config',
		sab,
		config: {
			relayUrl: String(options.config?.relayUrl || ''),
			dohEndpoints: Array.isArray(options.config?.dohEndpoints)
				? options.config.dohEndpoints
				: undefined,
		},
	});

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	// Short handshake: the nested worker stores READY before it starts looping.
	// Await (do not Atomics.wait) so the child's startup can complete.
	const deadline = Date.now() + readyTimeoutMs;
	while (Atomics.load(ctrl, NET_LAYOUT.READY) === 0) {
		if (lastError) break;
		const left = deadline - Date.now();
		if (left <= 0) break;
		await sleep(Math.min(25, Math.max(1, left)));
	}
	const ready = Atomics.load(ctrl, NET_LAYOUT.READY) !== 0;
	if (!ready) {
		try { worker.terminate(); } catch { /* ignore */ }
		return {
			net: null,
			ready: false,
			error: lastError || `net worker not ready after ${readyTimeoutMs} ms`,
			sab, workerUrl, terminate() {}, stats: () => null,
		};
	}

	function rpc(kind, args, req, timeoutMs) {
		if (dead) return { ret: -E.EIO, buf: new Uint8Array(0) };
		const bytes = req && req.length ? req : new Uint8Array(0);
		const n = Math.min(bytes.length, NET_LAYOUT.REQ_CAP);
		if (n) reqArea.set(bytes.subarray(0, n), 0);
		Atomics.store(ctrl, NET_LAYOUT.KIND, kind | 0);
		Atomics.store(ctrl, NET_LAYOUT.REQ_LEN, n);
		for (let i = 0; i < 8; i++) {
			Atomics.store(ctrl, NET_LAYOUT.ARG0 + i, Number(args?.[i] ?? 0) | 0);
		}
		seq = (seq + 1) | 0;
		if (seq <= 0) seq = 1;
		Atomics.store(ctrl, NET_LAYOUT.SEQ, seq);
		Atomics.notify(ctrl, NET_LAYOUT.SEQ);

		const deadline = Date.now() + (Math.max(0, timeoutMs | 0) || 0) + RPC_GRACE_MS;
		for (;;) {
			if (Atomics.load(ctrl, NET_LAYOUT.ACK) === seq) break;
			if (dead) return { ret: -E.EIO, buf: new Uint8Array(0) };
			const left = deadline - Date.now();
			if (left <= 0) {
				// Deliberately not retried: the worker may still be blocked in
				// a fetch/WebSocket callback, and re-sending would duplicate a
				// data command.  The guest sees a plain timeout.
				lastError = `net command ${kind} timed out`;
				return { ret: -E.ETIMEDOUT, buf: new Uint8Array(0) };
			}
			Atomics.wait(ctrl, NET_LAYOUT.ACK, Atomics.load(ctrl, NET_LAYOUT.ACK),
				Math.min(250, left));
		}
		const ret = Atomics.load(ctrl, NET_LAYOUT.RET) | 0;
		const len = Math.min(
			Math.max(0, Atomics.load(ctrl, NET_LAYOUT.RES_LEN)),
			NET_LAYOUT.RES_CAP
		);
		const buf = len ? resArea.slice(0, len) : new Uint8Array(0);
		return { ret, buf };
	}

	function readPeer(buf) {
		if (buf.length < 5) return { host: '', port: 0, dataOffset: buf.length };
		const port = ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0;
		let end = 4;
		while (end < buf.length && buf[end] !== 0) end++;
		let host = '';
		try {
			host = new TextDecoder('utf-8').decode(buf.subarray(4, end));
		} catch {
			host = '';
		}
		// The payload starts after the NUL, not after `host.length` JS code
		// units (they can differ for a non-ASCII peer, and the guest payload
		// must never be shifted).
		return { host, port, dataOffset: Math.min(buf.length, end + 1) };
	}

	/*
	 * The object linux-host.mjs consumes.  Each method returns the worker's
	 * number (negative = -errno) or the record shape documented in the host.
	 */
	const net = {
		socket(fd, domain, type, protocol) {
			return rpc(NET_CMD.SOCKET, [fd, domain, type, protocol], null, 2000).ret;
		},
		bind() {
			// The worker has no local bind state: a browser socket cannot
			// listen, so bind(2) only needs to succeed for getsockname() to
			// keep reporting the descriptor as a socket.
			return 0;
		},
		connect(fd, host, port) {
			const bytes = new TextEncoder().encode(String(host || '') + '\0');
			return rpc(NET_CMD.CONNECT, [fd, port], bytes, 2000).ret;
		},
		send(fd, data) {
			return rpc(NET_CMD.SEND, [fd], toBytes(data), 5000).ret;
		},
		sendto(fd, data, host, port) {
			const hostBytes = new TextEncoder().encode(String(host || '') + '\0');
			const payload = toBytes(data);
			const req = new Uint8Array(4 + hostBytes.length + payload.length);
			req[0] = (port >>> 24) & 0xff;
			req[1] = (port >>> 16) & 0xff;
			req[2] = (port >>> 8) & 0xff;
			req[3] = port & 0xff;
			req.set(hostBytes, 4);
			req.set(payload, 4 + hostBytes.length);
			return rpc(NET_CMD.SENDTO, [fd], req, 10000).ret;
		},
		recv(fd, max) {
			const out = rpc(NET_CMD.RECV, [fd, max], null, 6000);
			if (out.ret > 0) return { n: out.ret, bytes: out.buf };
			if (out.ret === 0) return { n: 0, eof: true };
			return { n: out.ret };
		},
		recvfrom(fd, max) {
			const out = rpc(NET_CMD.RECVFROM, [fd, max], null, 6000);
			if (out.ret > 0) {
				const peer = readPeer(out.buf);
				const body = out.buf.subarray(peer.dataOffset);
				return { n: out.ret, bytes: body, host: peer.host, port: peer.port };
			}
			return { n: out.ret };
		},
		close(fd) {
			return rpc(NET_CMD.CLOSE, [fd], null, 2000).ret;
		},
		shutdown() {
			// The relay protocol has no half-close frame; linux-host only
			// updates its own fd state and close(2) ends the tunnel.
			return 0;
		},
		getsockname() {
			return null; // the worker knows no local address
		},
		getpeername() {
			return null; // linux-host falls back to the connect() peer
		},
		getsockopt(fd, level, opt) {
			return rpc(NET_CMD.GETSOCKOPT, [fd, level, opt], null, 2000).ret;
		},
		poll(fd, events, timeoutMs) {
			const timeout = Math.max(0, Math.min(Number(timeoutMs) | 0, 30000));
			return rpc(NET_CMD.POLL, [fd, events, timeout], null, timeout + 5000).ret;
		},
		/*
		 * ICMP echo for a guest AF_INET/SOCK_RAW/IPPROTO_ICMP socket.
		 *
		 * `packet` is the ICMP message the guest asked to send: an echo request
		 * (8-byte ICMP header + payload) or a whole IPv4 packet with
		 * IPPROTO_ICMP.  Returns the *synthetic* echo reply the guest reads:
		 *
		 *   { rttMs: number, ttl: number, src: string,
		 *     packet: Uint8Array, ipPacket: Uint8Array|null }
		 *
		 * `rttMs`/`ttl` are measured by the relay host's real `ping`; `packet`
		 * is the ICMP echo reply message (type 0, code 0, checksum, id, seq,
		 * payload) and `ipPacket` is the same reply behind a synthetic IPv4
		 * header for SOCK_RAW readers that expect one.  PROTOCOL.md states
		 * plainly that the packet is synthetic — only the numbers are real.
		 *
		 * If the relay has no usable /icmp endpoint this throws with
		 * `syserrno === -EOPNOTSUPP` (linux-host maps it straight to the
		 * guest's errno); it never invents an echo reply and never falls back
		 * to TCP.
		 */
		icmpEcho(host, packet, timeoutMs) {
			const request = toBytes(packet);
			const icmp = icmpMessageOf(request);
			const fields = icmpEchoFields(icmp);
			// An echo request with no data area is 8 bytes: the payload is empty,
			// not the header itself.
			const isEcho = icmp.length >= 8 && icmp[0] === 8;
			const payload = isEcho ? icmp.subarray(8) : icmp;
			const timeout = Math.max(200, Math.min(Number(timeoutMs) | 0 || 2000, 30000));
			const requestBytes = new TextEncoder().encode(JSON.stringify({
				host: String(host || ''),
				id: fields.id,
				seq: fields.seq,
				timeoutMs: timeout,
				payload: base64Of(payload),
			}));
			const out = rpc(NET_CMD.ICMP, [], requestBytes, timeout + 5000);
			let detail = null;
			if (out.buf.length) {
				try {
					detail = JSON.parse(new TextDecoder('utf-8').decode(out.buf));
				} catch {
					detail = null;
				}
			}
			if (out.ret !== 0) {
				const error = new Error(
					(detail && detail.error) || `ICMP echo failed (errno ${out.ret})`
				);
				// linux-host reads `syserrno` first and returns it unchanged as
				// the guest's negative errno; `errno` keeps other callers happy.
				error.syserrno = out.ret;
				error.errno = out.ret;
				if (detail && detail.code) error.relayCode = String(detail.code);
				throw error;
			}
			if (!detail || detail.ok !== true) {
				const error = new Error('ICMP relay returned no reply');
				error.syserrno = E.EOPNOTSUPP;
				error.errno = E.EOPNOTSUPP;
				throw error;
			}
			return {
				rttMs: Number(detail.rttMs),
				ttl: Number(detail.ttl),
				src: String(detail.src || ''),
				packet: base64Bytes(detail.packet),
				ipPacket: detail.ipPacket ? base64Bytes(detail.ipPacket) : null,
			};
		},
	};

	function toBytes(data) {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) {
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		}
		return new Uint8Array(0);
	}

	function stats() {
		if (dead) return null;
		const out = rpc(NET_CMD.STATS, [], null, 1500);
		if (out.ret !== 0 || out.buf.length === 0) return null;
		try {
			return JSON.parse(new TextDecoder('utf-8').decode(out.buf));
		} catch {
			return null;
		}
	}

	function terminate() {
		dead = true;
		try { worker.terminate(); } catch { /* ignore */ }
		worker = null;
	}

	return { net, ready, error: lastError, sab, workerUrl, terminate, stats };
}
