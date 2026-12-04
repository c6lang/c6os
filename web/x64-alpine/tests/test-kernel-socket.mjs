#!/usr/bin/env node
/*
 * Integration test: the REAL c6os.wasm kernel + the x64-alpine adapter's
 * SocketHost + a fake synchronous net object.  This exercises the exact
 * env.c6_wasm_socket_* import signatures the prebuilt kernel imports (42
 * imports total), without needing a guest program: linux_syscall(41..55) is
 * called directly on the kernel export.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../web/adapter.mjs';
import { ImageFs } from '../web/vfs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SCRATCH = 0x180000;
const S_SOCKADDR = SCRATCH + 0x2a00;
const S_SOCKLEN = S_SOCKADDR + 0x80;
const S_DATA = SCRATCH + 0x4000;

const calls = [];
const net = {
	socket(fd, domain, type, protocol) {
		calls.push(['socket', fd, domain, type, protocol]);
		return fd;
	},
	connect(fd, host, port) { calls.push(['connect', fd, host, port]); return 0; },
	send(fd, data) { calls.push(['send', fd, data.length, Buffer.from(data).toString()]); return data.length; },
	recv(fd, max) { calls.push(['recv', fd, max]); return { n: 5, bytes: new TextEncoder().encode('hello') }; },
	sendto(fd, data, host, port) { calls.push(['sendto', fd, Buffer.from(data).toString(), host, port]); return data.length; },
	recvfrom(fd, max) { calls.push(['recvfrom', fd, max]); return { n: 4, bytes: new TextEncoder().encode('pong'), host: '10.1.2.3', port: 5353 }; },
	getsockopt(fd, level, opt) { calls.push(['getsockopt', fd, level, opt]); return -111; },
	poll(fd, events, timeout) { calls.push(['poll', fd, events, timeout]); return 0x5; },
	close(fd) { calls.push(['close', fd]); return 0; },
};

const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'web/x64-alpine/image/manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(REPO, 'web/x64-alpine/image/image.bin'));
const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
const tty = { write() {}, read() { return new Uint8Array(0); }, poll() { return 0; }, setTermios() {} };

const rt = await createRuntime({
	c6osWasm: fs.readFileSync(path.join(REPO, 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm')),
	guestWasm: fs.readFileSync(path.join(REPO, 'web/x64-alpine/build/busybox-sh-uya.wasm')),
	image,
	fs: image.fs,
	tty,
	net,
	log: () => {},
});

const ks = (...args) => Number(rt.kernel.exports.linux_syscall(...args.map((v) => BigInt(v))));
const view = new DataView(rt.kernelMemory.buffer);
const mem = new Uint8Array(rt.kernelMemory.buffer);

/* socket(AF_INET, SOCK_STREAM, 0) -> fd 3 */
const fd = ks(41, 2, 1, 0, 0, 0, 0);
assert.equal(fd, 3);
assert.deepEqual(calls.at(-1), ['socket', 3, 2, 1, 0]);

/* connect: kernel-side sockaddr_in 127.0.0.1:8080 */
view.setUint16(S_SOCKADDR, 2, true);
view.setUint16(S_SOCKADDR + 2, 8080, false);
mem.set([127, 0, 0, 1], S_SOCKADDR + 4);
assert.equal(ks(42, fd, S_SOCKADDR, 16, 0, 0, 0), 0);
assert.deepEqual(calls.at(-1), ['connect', 3, '127.0.0.1', 8080]);

/* sendto(44) with NULL address is glibc send(); kernel 44 -> host send */
mem.set(new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n'), S_DATA);
assert.equal(ks(44, fd, S_DATA, 18, 0, 0, 0), 18);
assert.deepEqual(calls.at(-1), ['send', 3, 18, 'GET / HTTP/1.0\r\n\r\n']);

/* recvfrom(45) NULL address -> host recvfrom; kernel copies bytes to S_DATA */
mem.fill(0, S_DATA, S_DATA + 8);
assert.equal(ks(45, fd, S_DATA, 8, 0, 0, 0), 4);
assert.equal(Buffer.from(mem.subarray(S_DATA, S_DATA + 4)).toString(), 'pong');

/* recvfrom with sockaddr: peer written back by SocketHost */
view.setUint32(S_SOCKLEN, 16, true);
assert.equal(ks(45, fd, S_DATA, 16, 0, S_SOCKADDR, S_SOCKLEN), 4);
assert.equal(view.getUint16(S_SOCKADDR, true), 2);
assert.equal(view.getUint16(S_SOCKADDR + 2, false), 5353);
assert.deepEqual([...mem.subarray(S_SOCKADDR + 4, S_SOCKADDR + 8)], [10, 1, 2, 3]);
assert.equal(view.getUint32(S_SOCKLEN, true), 16);

/* getsockopt(SO_ERROR) through the real kernel branch */
view.setInt32(S_SOCKADDR, 1234, true);
view.setUint32(S_SOCKLEN, 4, true);
assert.equal(ks(55, fd, 1, 4, S_SOCKADDR, S_SOCKLEN, 0), 0);
assert.equal(view.getInt32(S_SOCKADDR, true), 111);

/* setsockopt(54) is a documented no-op for a supported option */
view.setInt32(S_DATA, 1, true);
assert.equal(ks(54, fd, 1, 9, S_DATA, 4, 0), 0);

/* close(3) -> object teardown -> c6_wasm_socket_close */
assert.equal(ks(3, fd, 0, 0, 0, 0, 0), 0);
assert.deepEqual(calls.at(-1), ['close', 3]);

/* ---- guest-dispatch marshalling: same kernel, but through adapter's new
 * sysSocket()/sysConnect()/sysSendto()/sysRecvfrom() wrappers, which must copy
 * guest pointers into kernel scratch.  No guest _start is run. */
const gmem = new Uint8Array(rt.guestMemory.buffer);
const G_ADDR = 0x200000;
const G_DATA = 0x210000;
const G_RECV = 0x220000;
const dispatch = (...args) => Number(rt._guestDispatch(...args.map((v) => BigInt(v))));
const fd2 = dispatch(41, 2, 1, 0, 0, 0, 0);
assert.equal(fd2, 4);
new DataView(rt.guestMemory.buffer).setUint16(G_ADDR, 2, true);
new DataView(rt.guestMemory.buffer).setUint16(G_ADDR + 2, 9090, false);
gmem.set([192, 168, 1, 9], G_ADDR + 4);
assert.equal(dispatch(42, fd2, G_ADDR, 16, 0, 0, 0), 0);
assert.deepEqual(calls.at(-1), ['connect', 4, '192.168.1.9', 9090]);
gmem.set(new TextEncoder().encode('guest-bytes'), G_DATA);
assert.equal(dispatch(44, fd2, G_DATA, 11, 0, 0, 0), 11);
assert.deepEqual(calls.at(-1), ['send', 4, 11, 'guest-bytes']);
gmem.fill(0, G_RECV, G_RECV + 8);
assert.equal(dispatch(45, fd2, G_RECV, 8, 0, 0, 0), 4);
assert.equal(Buffer.from(gmem.subarray(G_RECV, G_RECV + 4)).toString(), 'pong');
assert.equal(dispatch(3, fd2, 0, 0, 0, 0, 0), 0);
assert.deepEqual(calls.at(-1), ['close', 4]);

console.log('PASS: real c6os kernel + x64-alpine socket host (' +
	calls.length + ' host calls)');
