/*
 * net-host.mjs — c6os host-import half of the browser socket path for the
 * x64-alpine adapter.  It maps the nine env.c6_wasm_socket_* /
 * c6_wasm_getsockopt / c6_wasm_setsockopt imports onto the synchronous
 * net-bridge API (./net-bridge.mjs, the same protocol as
 * tools/wasm-alpine-pages/browser/net-bridge.mjs).
 *
 * Pointer discipline: every method here receives *kernel linear-memory
 * offsets*, never guest pointers.  The c6os wasm kernel validates that those
 * offsets are inside its own 2 MiB memory (KERNEL_MEM_LIMIT) and then calls
 * these host imports.  adapter.mjs copies guest -> kernel scratch before the
 * syscall enters the kernel and copies any result back guest <- kernel
 * afterwards, exactly like every fs call in the existing adapter.
 *
 * fd discipline: c6os uses the host fd returned by c6_wasm_socket_open() as
 * the guest-visible fd (fd_mark(fd, OBJ_SOCKET)).  It must therefore come
 * from the same monotonic allocator as ImageFs.open(), otherwise a socket
 * would overwrite an open file descriptor in c6os's per-process fd table.
 * The adapter passes ImageFs.reserveFd() when available; the fallback in
 * adapter.mjs keeps a private monotonic counter and skips known fds.
 *
 * Honesty: with no bridge (`net === null`) every reachable entry point
 * returns -ENOSYS (setsockopt included); nothing here fabricates success.
 * Server/listen sockets are not supported by the bridge protocol, so the
 * guest sees the kernel's own clean errors for those syscalls.
 *
 * SOCK_RAW: only AF_INET/SOCK_RAW/IPPROTO_ICMP exists, and only when the
 * bridge exposes icmpEcho() (the relay measures the real round trip, the
 * reply bytes are labelled synthetic).  Everything else is refused at open().
 */

export const NET_REQ_CAP = 64 * 1024;   // must match net-bridge REQ_CAP
export const NET_RES_CAP = 256 * 1024;  // must match net-bridge RES_CAP

const E = Object.freeze({
	EBADF: -9, EFAULT: -14, EINVAL: -22, EIO: -5, ENOPROTOOPT: -92,
	EAFNOSUPPORT: -97, EMSGSIZE: -90, ENOSYS: -38,
	EPROTONOSUPPORT: -93, EOPNOTSUPP: -95,
});

export class SocketHost {
	/**
	 * @param {object} options
	 * @param {object|null} options.net  the object returned by createNetBridge().net
	 * @param {() => WebAssembly.Memory} options.memoryOf  kernel memory getter
	 * @param {() => number} options.allocFd  monotonic guest-visible fd allocator
	 * @param {(line: string) => void} [options.log]
	 */
	constructor(options = {}) {
		this.net = options.net || null;
		this.memoryOf = typeof options.memoryOf === 'function'
			? options.memoryOf
			: () => options.memory;
		this.allocFd = options.allocFd || (() => {
			throw new Error('SocketHost needs allocFd');
		});
		this.log = options.log || (() => {});
		this.fds = new Set();
	}

	get enabled() {
		return !!this.net;
	}

	has(fd) {
		return this.fds.has(fd | 0);
	}

	mem() {
		return new Uint8Array(this.memoryOf().buffer);
	}

	view() {
		return new DataView(this.memoryOf().buffer);
	}

	rangeOk(ptr, len) {
		const size = this.memoryOf().buffer.byteLength;
		const p = ptr >>> 0;
		const n = len >>> 0;
		return p <= size && n <= size - p;
	}

	/* ---- sockaddr decode / encode ---------------------------------- */

	/** Decode x86_64 struct sockaddr_in / sockaddr_in6 from kernel memory. */
	decodeSockaddr(ptr, len) {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (n < 16 || !this.rangeOk(p, n)) return { err: E.EFAULT };
		const view = this.view();
		const mem = this.mem();
		const family = view.getUint16(p, true);
		const port = view.getUint16(p + 2, false);
		if (family === 2) {
			return {
				host: [mem[p + 4], mem[p + 5], mem[p + 6], mem[p + 7]].join('.'),
				port,
			};
		}
		if (family === 10) {
			if (n < 28) return { err: E.EINVAL };
			const words = [];
			for (let i = 0; i < 8; i += 1) {
				words.push(((mem[p + 8 + i * 2] << 8) | mem[p + 8 + i * 2 + 1])
					.toString(16));
			}
			return { host: words.join(':'), port };
		}
		return { err: E.EAFNOSUPPORT };
	}

	/** Write x86_64 struct sockaddr_in / sockaddr_in6 back into kernel memory. */
	encodeSockaddr(ptr, host, port) {
		const p = ptr >>> 0;
		if (!p || !this.rangeOk(p, 16)) return E.EFAULT;
		const view = this.view();
		const mem = this.mem();
		const ipv6 = String(host || '').includes(':');
		view.setUint16(p, ipv6 ? 10 : 2, true);
		view.setUint16(p + 2, port & 0xffff, false);
		if (!ipv6) {
			const parts = String(host || '0.0.0.0').split('.').map(Number);
			for (let i = 0; i < 4; i += 1) mem[p + 4 + i] = parts[i] || 0;
			mem.fill(0, p + 8, p + 16);
			return 16;
		}
		const halves = String(host).split('::');
		const head = halves[0] ? halves[0].split(':') : [];
		const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
		const missing = 8 - head.length - tail.length;
		const words = head.concat(Array(Math.max(0, missing)).fill('0'), tail);
		view.setUint32(p + 4, 0, true); // sin6_flowinfo
		for (let i = 0; i < 8; i += 1) {
			const w = parseInt(words[i] || '0', 16) || 0;
			mem[p + 8 + i * 2] = (w >> 8) & 0xff;
			mem[p + 8 + i * 2 + 1] = w & 0xff;
		}
		view.setUint32(p + 24, 0, true); // sin6_scope_id
		return 28;
	}

	/* ---- env.c6_wasm_socket_* -------------------------------------- */

	open(domain, type, protocol) {
		if (!this.net) return E.ENOSYS;
		const baseType = type & 0xff; // strip SOCK_CLOEXEC/SOCK_NONBLOCK
		// AF_INET/SOCK_RAW is the guest ping(1) path (BusyBox builds an
		// IPPROTO_ICMP raw socket).  It is ICMP-only and needs the bridge's
		// real relay echo; see openRaw().
		if (baseType === 3) return this.openRaw(domain, protocol);
		if (domain !== 2 && domain !== 10) return E.EAFNOSUPPORT;
		if (baseType !== 1 && baseType !== 2) return E.EAFNOSUPPORT;
		const fd = this.allocFd();
		const ret = this.net.socket(fd, domain, baseType, protocol);
		if (ret < 0) return ret;
		this.fds.add(fd);
		return ret;
	}

	/*
	 * AF_INET/SOCK_RAW.  Only ICMP echo is implemented, and only when the
	 * bridge can really ask the relay for a measured echo (net.icmpEcho,
	 * net-bridge.mjs).  Without it the socket would have no source of truth
	 * for a reply, so the open fails with EOPNOTSUPP instead of handing the
	 * guest a descriptor whose recvfrom() could only invent an answer.
	 * The worker owns the ICMP queue: sendto() carries the guest's echo
	 * request, recvfrom() returns the reply bytes plus the reply source host.
	 */
	openRaw(domain, protocol) {
		if (domain !== 2) return E.EAFNOSUPPORT;
		// IPPROTO_ICMP is 1; 0 is "default protocol" and, for a raw socket
		// that can only ever do ICMP, means ICMP as well.
		const proto = protocol | 0;
		if (proto !== 1 && proto !== 0) return E.EPROTONOSUPPORT;
		if (!this.net || typeof this.net.icmpEcho !== 'function') {
			return E.EOPNOTSUPP;
		}
		const fd = this.allocFd();
		const ret = this.net.socket(fd, 2, 3, 1);
		if (ret < 0) return ret;
		this.fds.add(fd);
		return ret;
	}

	connect(fd, addr, addrlen) {
		if (!this.net) return E.ENOSYS;
		const peer = this.decodeSockaddr(addr, addrlen);
		if (peer.err) return peer.err;
		return this.net.connect(fd, peer.host, peer.port);
	}

	send(fd, buf, len, flags) {
		if (!this.net) return E.ENOSYS;
		const n = len >>> 0;
		if (!n) return 0;
		if (!this.rangeOk(buf, n)) return E.EFAULT;
		let done = 0;
		while (done < n) {
			const chunk = Math.min(n - done, NET_REQ_CAP);
			const data = this.mem().slice((buf >>> 0) + done, (buf >>> 0) + done + chunk);
			const ret = this.net.send(fd, data);
			if (ret < 0) return done > 0 ? done : ret;
			done += ret;
			if (ret < chunk) break;
		}
		return done;
	}

	recv(fd, buf, len, flags) {
		if (!this.net) return E.ENOSYS;
		const want = Math.min(len >>> 0, NET_RES_CAP);
		if (!want) return 0;
		if (!this.rangeOk(buf, want)) return E.EFAULT;
		const out = this.net.recv(fd, want);
		if (!out || typeof out.n !== 'number') return E.EIO;
		if (out.n > 0 && out.bytes && out.bytes.length) {
			this.mem().set(out.bytes.subarray(0, out.n), buf >>> 0);
		}
		return out.n;
	}

	sendto(fd, buf, len, flags, addr, addrlen) {
		if (!this.net) return E.ENOSYS;
		const n = len >>> 0;
		if (!this.rangeOk(buf, n)) return E.EFAULT;
		if (!addr || !addrlen) return this.send(fd, buf, len, flags);
		const peer = this.decodeSockaddr(addr, addrlen);
		if (peer.err) return peer.err;
		if (n > NET_REQ_CAP - 128) return E.EMSGSIZE;
		const data = this.mem().slice(buf >>> 0, (buf >>> 0) + n);
		return this.net.sendto(fd, data, peer.host, peer.port);
	}

	recvfrom(fd, buf, len, flags, addr, addrlenp) {
		if (!this.net) return E.ENOSYS;
		const want = Math.min(len >>> 0, NET_RES_CAP);
		if (!want) return 0;
		if (!this.rangeOk(buf, want)) return E.EFAULT;
		const out = this.net.recvfrom(fd, want);
		if (!out || typeof out.n !== 'number') return E.EIO;
		if (out.n > 0 && out.bytes && out.bytes.length) {
			this.mem().set(out.bytes.subarray(0, out.n), buf >>> 0);
		}
		if (out.n >= 0 && addr && addrlenp) {
			const max = this.view().getUint32(addrlenp >>> 0, true);
			const written = this.encodeSockaddr(addr, out.host || '127.0.0.1', out.port || 0);
			if (typeof written === 'number' && written > 0 && written <= max) {
				this.view().setUint32(addrlenp >>> 0, written, true);
			}
		}
		return out.n;
	}

	close(fd) {
		if (!this.net) return E.ENOSYS;
		this.fds.delete(fd | 0);
		return this.net.close(fd);
	}

	getsockopt(fd, level, optname, valPtr, lenPtr) {
		if (!this.net) return E.ENOSYS;
		const ret = this.net.getsockopt(fd, level, optname);
		if (ret === E.ENOPROTOOPT) return ret;
		// SO_ERROR's payload is the positive errno value (Linux's
		// getsockopt(2)); the net worker reports negative -errno.
		const value = ret < 0 ? -ret : ret;
		if (valPtr) this.view().setInt32(valPtr >>> 0, value | 0, true);
		if (lenPtr) this.view().setUint32(lenPtr >>> 0, 4, true);
		return 0;
	}

	setsockopt() {
		// The c6os kernel already restricted this call to SO_KEEPALIVE,
		// TCP_NODELAY, SO_RCVTIMEO and SO_SNDTIMEO.  The relay owns the
		// WebSocket/TCP flow control and net.recv already has a bounded wait,
		// so accepting these as documented no-ops is the same contract as
		// tools/wasm-linux/linux-host.mjs.  Unknown options never reach here.
		// With no bridge there is no socket to configure: stay honest.
		if (!this.net) return E.ENOSYS;
		return 0;
	}

	poll(fd, events, timeoutMs) {
		if (!this.net) return 0;
		return this.net.poll(fd, events, timeoutMs) >>> 0;
	}
}
