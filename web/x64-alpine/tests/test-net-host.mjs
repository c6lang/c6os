#!/usr/bin/env node
/*
 * Unit test for ../web/net-host.mjs.  It uses a 2 MiB fake kernel memory and a
 * fake synchronous net object (same API as createNetBridge().net) to prove the
 * c6os host-import mapping, sockaddr decode/encode, and the guest-fd allocator
 * contract (socket fds must share the file allocator so c6os fd_mark() never
 * collides with an open file descriptor).
 */
import assert from 'node:assert/strict';
import { SocketHost, NET_REQ_CAP } from '../web/net-host.mjs';

const memory = new WebAssembly.Memory({ initial: 32 }); // 2 MiB
const mem = new Uint8Array(memory.buffer);
const view = new DataView(memory.buffer);

let nextFd = 3;
const fileFds = new Set([3]); // simulate an open file fd=3 already
const allocFd = () => {
	while (fileFds.has(nextFd)) nextFd += 1;
	const fd = nextFd;
	nextFd += 1;
	return fd;
};

const calls = [];
const net = {
	socket(fd, domain, type, protocol) {
		calls.push(['socket', fd, domain, type, protocol]);
		return fd;
	},
	connect(fd, host, port) {
		calls.push(['connect', fd, host, port]);
		return 0;
	},
	send(fd, data) {
		calls.push(['send', fd, data.length, Buffer.from(data).toString()]);
		return data.length;
	},
	recv(fd, max) {
		calls.push(['recv', fd, max]);
		return { n: 5, bytes: new TextEncoder().encode('hello') };
	},
	sendto(fd, data, host, port) {
		calls.push(['sendto', fd, Buffer.from(data).toString(), host, port]);
		return data.length;
	},
	recvfrom(fd, max) {
		calls.push(['recvfrom', fd, max]);
		return { n: 4, bytes: new TextEncoder().encode('pong'), host: '10.1.2.3', port: 5353 };
	},
	getsockopt(fd, level, opt) {
		calls.push(['getsockopt', fd, level, opt]);
		return -111; // SO_ERROR value
	},
	poll(fd, events, timeout) {
		calls.push(['poll', fd, events, timeout]);
		return 0x5;
	},
	close(fd) {
		calls.push(['close', fd]);
		return 0;
	},
};

const host = new SocketHost({ net, memoryOf: () => memory, allocFd });
assert.equal(host.enabled, true);

/* open: type has SOCK_CLOEXEC (0x80000); must still be accepted and return fd 4
 * (fd 3 is the simulated open file). */
assert.equal(host.open(2, 1 | 0x80000, 0), 4);
assert.deepEqual(calls.at(-1), ['socket', 4, 2, 1, 0]);
assert.equal(host.has(4), true);

/* connect: sockaddr_in at 0x1000 -> 127.0.0.1:8080 */
view.setUint16(0x1000, 2, true);
view.setUint16(0x1002, 8080, false);
mem.set([127, 0, 0, 1], 0x1004);
assert.equal(host.connect(4, 0x1000, 16), 0);
assert.deepEqual(calls.at(-1), ['connect', 4, '127.0.0.1', 8080]);

/* send: kernel buffer at 0x2000 -> net.send bytes */
mem.set(new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n'), 0x2000);
assert.equal(host.send(4, 0x2000, 18, 0), 18);
assert.deepEqual(calls.at(-1), ['send', 4, 18, 'GET / HTTP/1.0\r\n\r\n']);

/* recv: net bytes copied into kernel memory */
mem.fill(0, 0x3000, 0x3008);
assert.equal(host.recv(4, 0x3000, 8, 0), 5);
assert.equal(Buffer.from(mem.subarray(0x3000, 0x3005)).toString(), 'hello');

/* sendto: sockaddr_in6 ::1:5353 -> host '0:0:0:0:0:0:0:1' */
view.setUint16(0x4000, 10, true);
view.setUint16(0x4002, 5353, false);
mem.fill(0, 0x4004, 0x401c);
mem[0x4008 + 15] = 1; // in6_addr starts at +8; last byte = ::1
mem.set(new TextEncoder().encode('dns'), 0x5000);
assert.equal(host.sendto(4, 0x5000, 3, 0, 0x4000, 28), 3);
assert.equal(calls.at(-1)[0], 'sendto');
assert.equal(calls.at(-1)[1], 4);
assert.equal(calls.at(-1)[3], '0:0:0:0:0:0:0:1');
assert.equal(calls.at(-1)[4], 5353);

/* recvfrom: peer encoded back into sockaddr_in and addrlen updated */
view.setUint32(0x6000, 16, true);
mem.fill(0, 0x7000, 0x7010);
assert.equal(host.recvfrom(4, 0x8000, 16, 0, 0x7000, 0x6000), 4);
assert.equal(view.getUint16(0x7000, true), 2);
assert.equal(view.getUint16(0x7002, false), 5353);
assert.deepEqual([...mem.subarray(0x7004, 0x7008)], [10, 1, 2, 3]);
assert.equal(view.getUint32(0x6000, true), 16);
assert.equal(Buffer.from(mem.subarray(0x8000, 0x8004)).toString(), 'pong');

/* getsockopt: SO_ERROR value written, getsockopt returns 0 */
view.setInt32(0x9000, 1234, true);
view.setUint32(0x9004, 4, true);
assert.equal(host.getsockopt(4, 1, 4, 0x9000, 0x9004), 0);
assert.equal(view.getInt32(0x9000, true), 111);
assert.equal(view.getUint32(0x9004, true), 4);

/* poll / setsockopt / close */
assert.equal(host.poll(4, 0x5, 250), 0x5);
assert.equal(host.setsockopt(4, 1, 9, 0x9000, 4), 0);
assert.equal(host.close(4), 0);
assert.equal(host.has(4), false);

/* disabled host: every entry point is honest -ENOSYS, no fake success */
const dead = new SocketHost({ net: null, memoryOf: () => memory, allocFd });
for (const [name, value] of Object.entries({
	open: dead.open(2, 1, 0),
	connect: dead.connect(1, 0x1000, 16),
	send: dead.send(1, 0x2000, 1, 0),
	recv: dead.recv(1, 0x3000, 1, 0),
	sendto: dead.sendto(1, 0x5000, 1, 0, 0, 0),
	recvfrom: dead.recvfrom(1, 0x8000, 1, 0, 0, 0),
	close: dead.close(1),
	getsockopt: dead.getsockopt(1, 1, 4, 0, 0),
	setsockopt: dead.setsockopt(1, 1, 9, 0, 4),
})) {
	assert.equal(value, -38, name + ' must return -ENOSYS');
}
assert.equal(dead.poll(1, 5, 10), 0);

/* oversize send is split into NET_REQ_CAP chunks, not silently truncated */
const big = new Uint8Array(NET_REQ_CAP + 7);
mem.set(big, 0x100000);
const before = calls.length;
const host2 = new SocketHost({ net, memoryOf: () => memory, allocFd });
assert.equal(host2.open(2, 1, 0), 5);
const sent = host2.send(5, 0x100000, big.length, 0);
assert.equal(sent, big.length);
const sends = calls.slice(before).filter((c) => c[0] === 'send');
assert.equal(sends.length, 2);
assert.equal(sends[0][2], NET_REQ_CAP);
assert.equal(sends[1][2], 7);

console.log('PASS: x64-alpine net-host unit test');
