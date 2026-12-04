import { ImageFs } from '../web/vfs.mjs';
import { createProcfs } from '../web/procfs.mjs';

const manifest = {
	format: 'c6os-x64-alpine-image/1',
	writable: ['/tmp'],
	entries: [
		{ path: '/', kind: 'dir', mode: 0o755, mtimeMs: 1700000000000 },
		{ path: '/proc', kind: 'dir', mode: 0o555, mtimeMs: 1700000000000 },
		{ path: '/bin', kind: 'dir', mode: 0o755, mtimeMs: 1700000000000 },
		{ path: '/bin/busybox', kind: 'file', mode: 0o755, offset: 0, bytes: 4, mtimeMs: 1700000000000 },
	],
};
const blob = new TextEncoder().encode('ELF!');
const fs = new ImageFs(manifest, blob);

const mem = new WebAssembly.Memory({ initial: 16 });
const page = new Uint8Array(mem.buffer);
const writeStr = (s, off = 0x1000) => {
	const b = new TextEncoder().encode(s + '\0');
	page.set(b, off);
	return off;
};
const writeBuf = (n, off = 0x3000) => { page.fill(0, off, off + n); return off; };
const readStr = (off, len) => new TextDecoder().decode(page.subarray(off, off + len));
const readCStr = (off) => { let i = off; while (page[i] !== 0) i++; return readStr(off, i - off); };

function fakeProc(pid, extra = {}) {
	return {
		pid, ppid: extra.ppid ?? 0, kernelSlot: pid, state: extra.state ?? 'runnable',
		exitCode: extra.exitCode ?? null, reaped: extra.reaped ?? false,
		argv: extra.argv ?? ['busybox', 'sh'], execPath: extra.execPath ?? '/bin/busybox',
		startNs: Date.now() - 4000, memory: new WebAssembly.Memory({ initial: 4 }),
		cpuNs: extra.cpuNs ?? 0,
	};
}
const p1 = fakeProc(1, { state: 'running', argv: ['busybox', 'sh'], execPath: '/bin/busybox' });
const p2 = fakeProc(2, { state: 'done', exitCode: 0, ppid: 1, argv: ['ps'], execPath: '/bin/ps' });
const p3 = fakeProc(3, { state: 'done', exitCode: 0, ppid: 1, reaped: true, argv: ['x'], execPath: '/bin/x' });
const p4 = fakeProc(4, { state: 'replaced', argv: ['y'], execPath: '/bin/y' });
const runtime = {
	processes: new Map([[1, p1], [2, p2], [3, p3], [4, p4]]),
	nextPid: 5,
	bootMs: Date.now() - 5000,
	memTotalBytes: 2 * 1024 * 1024 * 1024,
	currentProc: p1,
	fs,
};
fs.procfs = createProcfs(runtime);
fs.procPid = 1;

let failures = 0;
function check(name, cond, detail = '') {
	if (cond) console.log('PASS', name);
	else { failures++; console.log('FAIL', name, detail); }
}

// /proc lookup and getdents
const root = fs.lookup('/proc');
check('lookup /proc is dir', root.node && root.node.kind === 'dir');
check('root has meminfo', root.node.entries.some((e) => e.name === 'meminfo'));
check('root lists pids 1,2 (not reaped 3, replaced 4)', root.node.entries.some((e) => e.name === '1') && root.node.entries.some((e) => e.name === '2') && !root.node.entries.some((e) => e.name === '3') && !root.node.entries.some((e) => e.name === '4'));

const dfd = fs.open(mem, -100, writeStr('/proc'), 0, 0x10000, 0);
check('open /proc', dfd >= 0, String(dfd));
const dBuf = writeBuf(4096);
const n = fs.getdents64(mem, dfd, dBuf, 4096);
check('getdents /proc bytes > 0', n > 0, String(n));
const names = [];
for (let off = dBuf; off < dBuf + n;) {
	const reclen = new DataView(mem.buffer).getUint16(off + 16, true);
	names.push(readCStr(off + 19));
	off += reclen;
}
console.log('getdents names:', names.join(','));
check('getdents contains self/meminfo/1', names.includes('self') && names.includes('meminfo') && names.includes('1'));

const fdStat = fs.open(mem, -100, writeStr('/proc/2/stat'), 0, 0, 0);
check('open /proc/2/stat', fdStat >= 0, String(fdStat));
const statBuf = writeBuf(4096);
const sn = fs.read(mem, fdStat, statBuf, 4096);
const statText = readStr(statBuf, sn);
console.log('stat:', JSON.stringify(statText));
check('stat has pid/comm/state', /^2 \(ps\) Z 1 /.test(statText));
check('stat ends with cpu field', statText.trim().split(' ').length >= 39);

const fdCmd = fs.open(mem, -100, writeStr('/proc/1/cmdline'), 0, 0, 0);
const cmdBuf = writeBuf(64);
const cn = fs.read(mem, fdCmd, cmdBuf, 64);
const cmd = readStr(cmdBuf, cn);
check('cmdline split', cmd === 'busybox\0sh\0', JSON.stringify(cmd));

const fdMem = fs.open(mem, -100, writeStr('/proc/meminfo'), 0, 0, 0);
const memBuf = writeBuf(4096);
const mn = fs.read(mem, fdMem, memBuf, 4096);
check('meminfo MemTotal', readStr(memBuf, mn).includes('MemTotal:       2097152 kB'));

// stat of /proc/2 (uid from proc dir)
const statStruct = writeBuf(144);
const strc = fs.stat(mem, -100, writeStr('/proc/2'), statStruct, 0);
check('stat /proc/2 rc', strc === 0, String(strc));
const dv = new DataView(mem.buffer, statStruct, 144);
check('proc dir uid=0 mode dir', dv.getUint32(28, true) === 0 && (dv.getUint32(24, true) & 0o170000) === 0o040000);

// read-only enforcement
const wfd = fs.open(mem, -100, writeStr('/proc/meminfo'), 0, 1, 0);
check('write-open meminfo EACCES', wfd === -13, String(wfd));

// self aliases
const lfd = fs.readlinkat(mem, -100, writeStr('/proc/self'), 0, writeBuf(64), 64);
check('readlink /proc/self = 1', lfd === 1 && readStr(0x3000, 1) === '1', String(lfd));
const selfStat = fs.open(mem, -100, writeStr('/proc/self/stat'), 0, 0, 0);
check('open /proc/self/stat', selfStat >= 0, String(selfStat));

// /proc/net/dev
const fdNet = fs.open(mem, -100, writeStr('/proc/net/dev'), 0, 0, 0);
const netBuf = writeBuf(1024);
const nn = fs.read(mem, fdNet, netBuf, 1024);
const netText = readStr(netBuf, nn);
check('net/dev has lo and compressed header', netText.includes('lo:') && netText.includes('compressed'));

process.exit(failures ? 1 : 0);
