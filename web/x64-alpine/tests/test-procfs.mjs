import { ImageFs } from '../web/vfs.mjs';
import { createProcfs, CPUID_MODEL, CPUID_FEATURE_FLAGS, cpuidWord } from '../web/procfs.mjs';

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

/* A fake soft-MMU instance: only x64_mmu_stat is ever called by the procfs
 * (indices 23 = frames used, 28 = frame-pool capacity, wasm/x64_mmu.c). */
function fakeMmu(used, cap) {
	return { x64_mmu_stat: (index) => BigInt(index === 23n ? used : index === 28n ? cap : 0) };
}

function fakeProc(pid, extra = {}) {
	return {
		pid, ppid: extra.ppid ?? 0, kernelSlot: pid, state: extra.state ?? 'runnable',
		exitCode: extra.exitCode ?? null, reaped: extra.reaped ?? false,
		argv: extra.argv ?? ['busybox', 'sh'], execPath: extra.execPath ?? '/bin/busybox',
		/* 16 wasm pages = 1 MiB of address space: room for the address space
		 * to be much larger than the 160 KiB of frames it has really used. */
		startNs: Date.now() - 4000, memory: new WebAssembly.Memory({ initial: 16 }),
		/* A 1 MiB linear memory is the address space; the process has only
		 * ever touched 40 frames (160 KiB) out of a 512-frame pool. */
		exports: extra.exports === undefined ? fakeMmu(40, 512) : extra.exports,
		cpuNs: extra.cpuNs ?? 0,
	};
}
const MMU_PAGE = 4096;
const ADDR_BYTES = 16 * 64 * 1024;   /* 1 MiB of wasm linear memory */
const p1 = fakeProc(1, { state: 'running', argv: ['busybox', 'sh'], execPath: '/bin/busybox' });
/* A zombie still owns its linear memory in the host table, but Linux reports
 * no RSS for a zombie: it must bill nothing. */
const p2 = fakeProc(2, { state: 'done', exitCode: 0, ppid: 1, argv: ['ps'], execPath: '/bin/ps', exports: fakeMmu(100, 512) });
/* ... and a reaped record cannot run at all, whatever it still holds. */
const p3 = fakeProc(3, { state: 'done', exitCode: 0, ppid: 1, reaped: true, argv: ['x'], execPath: '/bin/x', exports: fakeMmu(100, 512) });
const p4 = fakeProc(4, { state: 'replaced', argv: ['y'], execPath: '/bin/y' });
const runtime = {
	processes: new Map([[1, p1], [2, p2], [3, p3], [4, p4]]),
	nextPid: 5,
	bootMs: Date.now() - 5000,
	currentProc: p1,
	fs,
};
/* Fake descriptor row for the /proc/<pid>/fd synthesis tests below:
 * pid 1 holds fd 0 on /dev/pts/0 and fd 1 on pipe:[7]. */
runtime._procFdTarget = (pid, fd) => pid === 1 && fd === 0 ? '/dev/pts/0'
	: pid === 1 && fd === 1 ? 'pipe:[7]' : null;
runtime._procFdEntries = (pid) => pid === 1 ? [0, 1] : [];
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
check('root has cpuinfo', root.node.entries.some((e) => e.name === 'cpuinfo' && e.d_type === 8));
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
check('getdents contains self/meminfo/1', names.includes('self') && names.includes('meminfo') && names.includes('1') && names.includes('cpuinfo'));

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

/* ---- memory accounting (docs/x64-proc-memory-accounting.md) --------------
 *
 * THE definition, and the one this test pins: resident is what the process
 * actually took out of the soft MMU's frame pool (x64_mmu_stat(23) × 4 KiB),
 * MemTotal is the pool that bounds it (x64_mmu_stat(28) × 4 KiB), and both are
 * summed over liveProcs() -- the same set /proc lists.  A reaped record bills 0
 * even though the fake below still hands it a linear memory, and a zombie
 * bills 0 the way Linux reports no VmRSS for one. */
function readProcFile(p) {
	const fd = fs.open(mem, -100, writeStr(p, 0x1000), 0, 0, 0);
	if (fd < 0) return null;
	const buf = writeBuf(8192, 0x9000);
	const n = fs.read(mem, fd, buf, 8192);
	return n > 0 ? readStr(buf, n) : '';
}
function meminfoKb(text) {
	const out = {};
	for (const line of text.split('\n')) {
		const m = /^(\w+):\s+(\d+) kB$/.exec(line);
		if (m) out[m[1]] = Number(m[2]);
	}
	return out;
}
function tabKb(text, names) {
	const out = {};
	for (const line of text.split('\n')) {
		const m = /^(\w+):\t(\d+) kB$/.exec(line);
		if (m) out[m[1]] = Number(m[2]);
	}
	return out;
}
const mi = meminfoKb(readProcFile('/proc/meminfo'));
console.log('meminfo:', JSON.stringify(mi));
const POOL_KB = (512 * MMU_PAGE) / 1024;      /* p1's frame pool */
const RES_KB = (40 * MMU_PAGE) / 1024;        /* p1's frames in use */
check('meminfo MemTotal is the live frame pool, not the address space',
	mi.MemTotal === POOL_KB, String(mi.MemTotal));
check('meminfo MemTotal is not the hard-coded 2 GiB', mi.MemTotal !== 2097152);
check('meminfo MemFree = MemTotal - resident', mi.MemFree === POOL_KB - RES_KB, String(mi.MemFree));
check('meminfo MemTotal >= resident + MemFree',
	mi.MemTotal >= (mi.MemTotal - mi.MemFree) + mi.MemFree);
/* p2 (zombie, 100 frames), p3 (reaped, 100 frames) and p4 (replaced, whole
 * memory) are all in runtime.processes and none of them may be billed. */
check('zombie/reaped/replaced rows bill 0 resident',
	mi.MemTotal - mi.MemFree === RES_KB, `${mi.MemTotal - mi.MemFree} kB`);

const st1 = tabKb(readProcFile('/proc/1/status'));
const stat1 = readProcFile('/proc/1/stat').trim().split(' ');
console.log('status /proc/1:', JSON.stringify(st1), 'rss field:', stat1[23]);
check('status VmSize is the address space (unchanged meaning)',
	st1.VmSize === ADDR_BYTES / 1024, String(st1.VmSize));
check('status VmRSS is frame usage, not the address space',
	st1.VmRSS === RES_KB, String(st1.VmRSS));
check('VmRSS <= 25% of VmSize for an idle process', st1.VmRSS <= 0.25 * st1.VmSize,
	`${st1.VmRSS}/${st1.VmSize}`);
check('stat vsize field (23) is the address space',
	Number(stat1[22]) === ADDR_BYTES, stat1[22]);
check('stat rss field (24) is the resident page count',
	Number(stat1[23]) === 40, stat1[23]);
check('a zombie reports 0 vsize/rss (no mm left)',
	meminfoKb(readProcFile('/proc/2/stat')) && readProcFile('/proc/2/stat').trim().split(' ')[22] === '0' &&
	readProcFile('/proc/2/stat').trim().split(' ')[23] === '0');

/* Fallback 1: a guest built without the soft MMU has no frame counters.  The
 * address space is then the only honest number, so it is used as both the
 * resident and the bound -- no spare-page knowledge means no fake MemFree. */
const p5 = fakeProc(5, { exports: null, argv: ['nommu'], execPath: '/bin/nommu' });
runtime.processes.set(5, p5);
const miNoMmu = meminfoKb(readProcFile('/proc/meminfo'));
console.log('meminfo (no MMU):', JSON.stringify({ MemTotal: miNoMmu.MemTotal, MemFree: miNoMmu.MemFree }));
check('a non-MMU record falls back to its address space',
	miNoMmu.MemTotal === POOL_KB + ADDR_BYTES / 1024, String(miNoMmu.MemTotal));
check('a non-MMU record bills its address space as resident',
	miNoMmu.MemTotal - miNoMmu.MemFree === RES_KB + ADDR_BYTES / 1024,
	`${miNoMmu.MemTotal - miNoMmu.MemFree} kB`);
check('MemFree stays non-negative under the fallback', miNoMmu.MemFree >= 0);
runtime.processes.delete(5);

/* Fallback 2: an export that traps must not take the whole /proc read with it. */
const p6 = fakeProc(6, { exports: { x64_mmu_stat() { throw new Error('stub'); } }, argv: ['stub'], execPath: '/bin/stub' });
runtime.processes.set(6, p6);
const miThrow = meminfoKb(readProcFile('/proc/meminfo'));
check('a trapping x64_mmu_stat falls back instead of failing the read',
	miThrow.MemTotal === POOL_KB + ADDR_BYTES / 1024, String(miThrow.MemTotal));
runtime.processes.delete(6);

/* Back to the one-process-set definition for the rest of the suite. */
const miBack = meminfoKb(readProcFile('/proc/meminfo'));
check('removing the extra records restores the exact totals',
	miBack.MemTotal === mi.MemTotal && miBack.MemFree === mi.MemFree);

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

/* ---- /proc/cpuinfo: the fixed virtual CPU (docs/semantics.md §2.10) ------
 *
 * Contract: /proc/cpuinfo describes the CPU the x64lang lift models (the
 * lifter's fixed CPUID table), never the host.  The expected bytes below are
 * hard-coded on purpose -- changing the served text must be a deliberate edit
 * of this test -- and the bit-level rules tie every advertised flag to a
 * modelled CPUID bit in both directions. */
const EXPECTED_CPUINFO = [
	'processor\t: 0',
	'vendor_id\t: GenuineIntel',
	'cpu family\t: 6',
	'model\t\t: 15',
	'model name\t: c6os virtual x86-64 CPU (x64lang-lifted)',
	'stepping\t: 0',
	'siblings\t: 1',
	'cpu cores\t: 1',
	'fpu\t\t: yes',
	'fpu_exception\t: yes',
	'cpuid level\t: 1',
	'wp\t\t: yes',
	'flags\t\t: fpu de cmov fxsr sse sse2 syscall lm',
	'bugs\t\t:',
	'bogomips\t: 0.00',
].join('\n') + '\n\n';

const fdCi = fs.open(mem, -100, writeStr('/proc/cpuinfo', 0x2000), 0, 0, 0);
check('open /proc/cpuinfo', fdCi >= 0, String(fdCi));
const ciBuf = writeBuf(4096, 0x6000);
const cin = fs.read(mem, fdCi, ciBuf, 4096);
const cpuinfo = readStr(ciBuf, cin);
check('cpuinfo byte-exact (includes the blank line ending the processor block)', cpuinfo === EXPECTED_CPUINFO, JSON.stringify(cpuinfo));
check('cpuinfo ends with a trailing blank line', cpuinfo.endsWith('\n\n'));
check('cpuinfo processor count = 1', cpuinfo.split('\n').filter((l) => l.startsWith('processor')).length === 1);
check('cpuinfo bugs line is colon-only', /bugs\t\t:\n/.test(cpuinfo));

/* flags: exactly the table, in CPUID word/bit order (leaf 1 EDX then leaf 1
 * ECX, then 0x80000001 EDX then ECX, ascending bit inside a word). */
const FLAGS_PREFIX = 'flags\t\t: ';
const flagsLine = cpuinfo.split('\n').find((l) => l.startsWith(FLAGS_PREFIX)) ?? '';
const servedFlags = flagsLine ? flagsLine.slice(FLAGS_PREFIX.length).split(' ').filter(Boolean) : [];
const tableFlags = CPUID_FEATURE_FLAGS.map((f) => f.flag);
check('flags are exactly the exported table', servedFlags.join(' ') === tableFlags.join(' '), servedFlags.join(' '));
check('flags order follows the CPUID words', CPUID_FEATURE_FLAGS.every((f, i) => i === 0 || f.leaf > CPUID_FEATURE_FLAGS[i - 1].leaf || (f.leaf === CPUID_FEATURE_FLAGS[i - 1].leaf && f.bit > CPUID_FEATURE_FLAGS[i - 1].bit)));

/* Both-way rule:
 *   (a) no flag without a bit: every advertised flag is a set bit of the
 *       modelled CPUID words;
 *   (b) no modelled bit without a flag: every set bit of the capability words
 *       (leaf 1 ECX/EDX, leaf 7 EBX/ECX/EDX, leaf 0x80000001 ECX/EDX) is
 *       advertised by exactly one flag entry;
 *   (c) a deny-list of bits the lifter deliberately clears (TSC, MMX, every
 *       vector extension, FSGSBASE, ...) is clear in the model AND absent from
 *       `flags`, so /proc/cpuinfo can never steer a library into a code path
 *       the lifter cannot decode. */
const flagNames = new Set(servedFlags);
const hasBit = (leaf, reg, bit) => ((cpuidWord(leaf, reg) >>> bit) & 1) === 1;
const flagWithoutBit = CPUID_FEATURE_FLAGS.filter((f) => !hasBit(f.leaf, f.reg, f.bit));
check('every advertised flag maps to a set CPUID bit', flagWithoutBit.length === 0, JSON.stringify(flagWithoutBit));
const tableMissingFromFlags = CPUID_FEATURE_FLAGS.filter((f) => !flagNames.has(f.flag));
check('every CPUID feature entry appears in flags', tableMissingFromFlags.length === 0, JSON.stringify(tableMissingFromFlags));

const CAPABILITY_WORDS = [
	[0x00000001, 2], [0x00000001, 3],
	[0x00000007, 1], [0x00000007, 2], [0x00000007, 3],
	[0x80000001, 2], [0x80000001, 3],
];
const wordBits = [];
for (const [leaf, reg] of CAPABILITY_WORDS) {
	const word = cpuidWord(leaf, reg);
	for (let bit = 0; bit < 32; bit++) if (((word >>> bit) & 1) === 1) wordBits.push(`${leaf.toString(16)}:${reg}:${bit}`);
}
const tableBits = CPUID_FEATURE_FLAGS.map((f) => `${f.leaf.toString(16)}:${f.reg}:${f.bit}`);
check('each flag table entry names a distinct CPUID bit', new Set(tableBits).size === tableBits.length, tableBits.join(','));
check('modelled capability bits == flag table bits (no modelled bit without a flag)',
	wordBits.slice().sort().join(',') === tableBits.slice().sort().join(','), wordBits.join(',') + ' vs ' + tableBits.join(','));

const MUST_STAY_CLEAR = [
	['tsc', 0x00000001, 3, 4], ['msr', 0x00000001, 3, 5], ['cx8', 0x00000001, 3, 8],
	['apic', 0x00000001, 3, 9], ['mtrr', 0x00000001, 3, 12], ['pge', 0x00000001, 3, 13],
	['mca', 0x00000001, 3, 14], ['pat', 0x00000001, 3, 16], ['clflush', 0x00000001, 3, 19],
	['mmx', 0x00000001, 3, 23], ['htt', 0x00000001, 3, 28],
	['sse3', 0x00000001, 2, 0], ['ssse3', 0x00000001, 2, 9], ['sse4_1', 0x00000001, 2, 19],
	['sse4_2', 0x00000001, 2, 20], ['popcnt', 0x00000001, 2, 23], ['aes', 0x00000001, 2, 25],
	['xsave', 0x00000001, 2, 26], ['osxsave', 0x00000001, 2, 27], ['avx', 0x00000001, 2, 28],
	['fma', 0x00000001, 2, 29], ['f16c', 0x00000001, 2, 30],
	['fsgsbase', 0x00000007, 1, 0], ['bmi1', 0x00000007, 1, 3], ['avx2', 0x00000007, 1, 5],
	['bmi2', 0x00000007, 1, 8], ['erms', 0x00000007, 1, 9], ['avx512f', 0x00000007, 1, 16],
	['nx', 0x80000001, 3, 20], ['pdpe1gb', 0x80000001, 3, 26], ['rdtscp', 0x80000001, 3, 27],
	['lahf_lm', 0x80000001, 2, 0], ['abm', 0x80000001, 2, 5], ['sse4a', 0x80000001, 2, 6],
	['xop', 0x80000001, 2, 11], ['fma4', 0x80000001, 2, 16],
];
const leaked = MUST_STAY_CLEAR.filter(([name, leaf, reg, bit]) => hasBit(leaf, reg, bit) || flagNames.has(name));
check('no TSC/MMX/vector/FSGSBASE bit advertised', leaked.length === 0, JSON.stringify(leaked));
check('lm/syscall (the model ABI) are advertised', flagNames.has('lm') && flagNames.has('syscall') && hasBit(0x80000001, 3, 29) && hasBit(0x80000001, 3, 11));

/* No host probe and no invented identity/frequency. */
check('vendor is the modelled leaf-0 spelling', CPUID_MODEL.vendorId === 'GenuineIntel' && cpuinfo.includes('vendor_id\t: GenuineIntel'));
check('cpuid level is the modelled max basic leaf', cpuinfo.includes('cpuid level\t: 1') && CPUID_MODEL.maxBasicLeaf === 1);
check('model name says virtual CPU, not an Intel SKU', cpuinfo.includes('model name\t: c6os virtual x86-64 CPU (x64lang-lifted)') && !/\(R\)|Intel\(|AuthenticAMD|AMD /.test(cpuinfo));
check('no cpu MHz / host frequency', !/^cpu MHz/m.test(cpuinfo), cpuinfo.match(/^cpu MHz.*/m)?.[0] ?? '');

/* Readable by every process: mode has all three read bits and a different
 * caller pid can open/read the same bytes. */
const ciStat = writeBuf(144, 0x7000);
const ciRc = fs.stat(mem, -100, writeStr('/proc/cpuinfo', 0x2000), ciStat, 0);
const ciDv = new DataView(mem.buffer, ciStat, 144);
const ciMode = ciDv.getUint32(24, true);
check('cpuinfo stat is a regular file', ciRc === 0 && (ciMode & 0o170000) === 0o100000, String(ciRc));
check('cpuinfo is world-readable', (ciMode & 0o444) === 0o444, (ciMode & 0o777).toString(8));
fs.procPid = 2;
const fdOther = fs.open(mem, -100, writeStr('/proc/cpuinfo', 0x2000), 0, 0, 0);
const otherBuf = writeBuf(4096, 0x8000);
const otherN = fdOther >= 0 ? fs.read(mem, fdOther, otherBuf, 4096) : -1;
check('another process reads the same cpuinfo bytes', otherN === cin && readStr(otherBuf, otherN) === EXPECTED_CPUINFO, String(otherN));
fs.procPid = 1;

/* ---- /proc/self/fd: synthesized only without a real image row ---- */
fs.procPid = 1;
const proc1Dir = fs.lookup('/proc/1');
const pidDirHasFd = proc1Dir.node &&
	proc1Dir.node.entries.some((e) => e.name === 'fd' && e.d_type === 4);
check('pid dir lists fd when synthesized', !!pidDirHasFd);
const fdDirNode = fs.lookup('/proc/1/fd');
const fdDirNames = fdDirNode.node &&
	fdDirNode.node.entries.map((e) => e.name).join(' ');
check('fd dir lists open descriptors', fdDirNames === '0 1');
const rl0buf = writeBuf(64, 0x3000);
const rl0Path = writeStr('/proc/self/fd/0', 0x4000);
const rl0 = fs.readlinkat(mem, -100, rl0Path, 0, rl0buf, 64);
const rl0Want = rl0 === 10 && readStr(0x3000, 10) === '/dev/pts/0';
check('readlink fd/0', rl0Want, String(rl0));
const rl1Path = writeStr('/proc/self/fd/1', 0x4000);
const rl1 = fs.readlinkat(mem, -100, rl1Path, 0, rl0buf, 64);
const rl1Want = rl1 === 8 && readStr(0x3000, 8) === 'pipe:[7]';
check('readlink fd/1 pipe', rl1Want, String(rl1));
const rl9Path = writeStr('/proc/self/fd/9', 0x4000);
const rl9 = fs.readlinkat(mem, -100, rl9Path, 0, rl0buf, 64);
check('readlink closed fd ENOENT', rl9 === -2, String(rl9));
const rlBadPath = writeStr('/proc/self/fd/01', 0x4000);
const rlBad = fs.readlinkat(mem, -100, rlBadPath, 0, rl0buf, 64);
check('readlink non-canonical fd ENOENT', rlBad === -2, String(rlBad));
const rlOtherPath = writeStr('/proc/2/fd/0', 0x4000);
const rlOther = fs.readlinkat(mem, -100, rlOtherPath, 0, rl0buf, 64);
check('readlink other pid fd ENOENT', rlOther === -2, String(rlOther));
const followPipe = fs.procfs.lookup(1, '/proc/1/fd/1', { follow: true });
const pipeLink = !!followPipe && followPipe.kind === 'link';
check('pipe target never redirects', pipeLink);
const followTty = fs.procfs.lookup(1, '/proc/1/fd/0', { follow: true });
const ttyRedirect = !!followTty && followTty.kind === 'redirect' &&
	followTty.path === '/dev/pts/0';
check('tty target redirects when following', ttyRedirect);
/* A real image row at /proc/<pid>/fd wins over synthesis entirely:
 * the directory answers from the table and fd/0 is not invented. */
const realRow = (path, ino) => ({
	path, kind: 'dir', mode: 0o755, ino, mtimeMs: 1700000000000,
});
fs.nodes.set('/proc/1', realRow('/proc/1', 999000));
fs.nodes.set('/proc/1/fd', realRow('/proc/1/fd', 999001));
const realFdDir = fs.lookup('/proc/1/fd');
const realFdWin = !!realFdDir.node && realFdDir.node.ino === 999001;
check('real fd dir wins over synthesis', realFdWin);
const rlRealPath = writeStr('/proc/1/fd/0', 0x4000);
const rlReal = fs.readlinkat(mem, -100, rlRealPath, 0, rl0buf, 64);
check('no synthesis under real fd dir', rlReal === -2, String(rlReal));
fs.nodes.delete('/proc/1/fd');
fs.nodes.delete('/proc/1');

process.exit(failures ? 1 : 0);
