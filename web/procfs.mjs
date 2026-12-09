/* Prototype /proc provider for the x64 ImageFs (scratch, not repo code). */
const USER_HZ = 100;
const PAGE_SIZE = 4096;

/* ---- fixed virtual CPU ---------------------------------------------------
 *
 * /proc/cpuinfo describes the CPU the lift actually models, never the host.
 * The model is the lifter's fixed CPUID table -- x64lang
 * src/x64/lower/m1.c6 `cpuid_value`, documented in docs/semantics.md §2.10 --
 * so the two must agree bit for bit and the same guest binary sees the same
 * features on every host:
 *
 *   leaf 0        vendor "GenuineIntel", max basic leaf 1
 *   leaf 1        EAX 0x000006f0 (family 6, model 0xf, stepping 0)
 *                 EBX 0 (no brand string, no CLFSH line size)
 *                 ECX 0 (no SSE3/SSSE3/SSE4/AVX/XSAVE/FMA/POPCNT/AES)
 *                 EDX 0x07008005 = FPU(0)|DE(2)|CMOV(15)|FXSR(24)|SSE(25)|SSE2(26)
 *   leaf 7        0
 *   leaf 0x80000000 EAX 0x80000001 (max extended leaf), rest 0
 *   leaf 0x80000001 EDX 0x20000800 = SYSCALL(11)|LM(29), rest 0
 *   other leaves  0
 *
 * Both `cpuid` and this module therefore describe one SSE2-only, non-TSC,
 * non-AVX x86-64 CPU: nothing here may advertise an instruction the lifter
 * cannot decode. `tests/test-procfs.mjs` checks the flag list against these
 * words in both directions, so the CPUID model and the strings served by
 * /proc/cpuinfo cannot silently drift apart.
 *
 * Register order inside each leaf is [EAX, EBX, ECX, EDX]; unlisted leaves
 * answer zero, exactly like the lifter's default. */
const CPUID_LEAVES = Object.freeze({
	0x00000000: Object.freeze([0x00000001, 0x756e6547, 0x6c65746e, 0x49656e69]),
	0x00000001: Object.freeze([0x000006f0, 0x00000000, 0x00000000, 0x07008005]),
	0x00000007: Object.freeze([0x00000000, 0x00000000, 0x00000000, 0x00000000]),
	0x80000000: Object.freeze([0x80000001, 0x00000000, 0x00000000, 0x00000000]),
	0x80000001: Object.freeze([0x00000000, 0x00000000, 0x00000000, 0x20000800]),
});

export const CPUID_REGISTERS = Object.freeze(['eax', 'ebx', 'ecx', 'edx']);

export const CPUID_MODEL = Object.freeze({
	vendorId: 'GenuineIntel',
	maxBasicLeaf: CPUID_LEAVES[0x00000000][0],
	maxExtendedLeaf: CPUID_LEAVES[0x80000000][0],
	leaves: CPUID_LEAVES,
});

/* The model name has to say what this CPU *is*: a lifted virtual x86-64, not
 * an Intel SKU. `vendor_id` above is "GenuineIntel" only because that is the
 * byte spelling in leaf 0 (it steers vendor-branched libc code onto the SSE2
 * baseline path); it is not a claim about real silicon. */
const CPU_MODEL_NAME = 'c6os virtual x86-64 CPU (x64lang-lifted)';

/* One entry per capability leaf bit the model sets. Order is the print order
 * and follows Linux's capability-word order -- leaf 1 EDX (word 0), leaf 1
 * ECX (word 1), 0x80000001 EDX (word 2), 0x80000001 ECX (word 3), ascending
 * bit inside a word -- so `flags` is deterministic. Flag names and bit numbers
 * are the CPUID ones; the comments name the lifter's rationale (docs/semantics.md
 * §2.10):
 *   fpu    leaf 1 EDX bit 0   x87 is baseline on x86-64
 *   de     leaf 1 EDX bit 2   debugging extensions (I/O breakpoints)
 *   cmov   leaf 1 EDX bit 15  baseline integer instruction
 *   fxsr   leaf 1 EDX bit 24  FXSAVE/FXRSTOR, architectural on x86-64
 *   sse    leaf 1 EDX bit 25  modelled vector subset
 *   sse2   leaf 1 EDX bit 26  the baseline the whole lift is built on
 *   syscall leaf 0x80000001 EDX bit 11  the ABI entry point (m1.c6 §2.10)
 *   lm     leaf 0x80000001 EDX bit 29  long mode is the execution model
 * Everything else stays clear: TSC(4)/MSR(5)/CX8(8)/APIC(9)/CLFSH(19)/
 * MMX(23)/HTT(28) in leaf 1 EDX, every leaf 1 ECX bit, every leaf 7 EBX bit
 * (FSGSBASE(0), BMI(3,8), AVX2(5), AVX512(16..)) and NX(20)/1GB(26)/
 * RDTSCP(27) plus all of extended ECX. */
export const CPUID_FEATURE_FLAGS = Object.freeze([
	{ flag: 'fpu', leaf: 0x00000001, reg: 3, bit: 0 },
	{ flag: 'de', leaf: 0x00000001, reg: 3, bit: 2 },
	{ flag: 'cmov', leaf: 0x00000001, reg: 3, bit: 15 },
	{ flag: 'fxsr', leaf: 0x00000001, reg: 3, bit: 24 },
	{ flag: 'sse', leaf: 0x00000001, reg: 3, bit: 25 },
	{ flag: 'sse2', leaf: 0x00000001, reg: 3, bit: 26 },
	{ flag: 'syscall', leaf: 0x80000001, reg: 3, bit: 11 },
	{ flag: 'lm', leaf: 0x80000001, reg: 3, bit: 29 },
].map(Object.freeze));

/* The CPUID word a feature bit lives in; unlisted leaves read as zero. */
export function cpuidWord(leaf, reg) {
	const words = CPUID_LEAVES[leaf];
	return words ? words[reg] >>> 0 : 0;
}

/* Intel family/model/stepping decoding of leaf 1 EAX (SDM: the extended
 * family/model fields only apply when the base field is 0xf/0x6 or 0xf). */
function cpuIdentity() {
	const eax = cpuidWord(0x00000001, 0);
	const baseFamily = (eax >>> 8) & 0xf;
	const baseModel = (eax >>> 4) & 0xf;
	const family = baseFamily === 0xf ? baseFamily + ((eax >>> 20) & 0xff) : baseFamily;
	const model = (baseFamily === 0x6 || baseFamily === 0xf) ? baseModel + (((eax >>> 16) & 0xf) << 4) : baseModel;
	return { family, model, stepping: eax & 0xf };
}

function hasCpuidFeature(flag) {
	const f = CPUID_FEATURE_FLAGS.find((e) => e.flag === flag);
	return f ? ((cpuidWord(f.leaf, f.reg) >>> f.bit) & 1) === 1 : false;
}

function procIno(path) {
	let h = 2166136261;
	for (let i = 0; i < path.length; i++) {
		h ^= path.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0) & 0x7fffffff || 1;
}

/* ---- memory accounting ----------------------------------------------------
 *
 * THE definition this file uses, for /proc/meminfo, /proc/<pid>/stat,
 * /proc/<pid>/status and sysinfo(2) alike (see
 * docs/x64-proc-memory-accounting.md):
 *
 *   one process set  every number below is summed over liveProcs(), the very
 *                    same list /proc lists.  (cpuSec()/statText() still walk
 *                    `runtime.processes` for cumulative counters; memory does
 *                    not, because a dead row must not pay for memory.)
 *
 *   address space    `p.memory.buffer.byteLength` -- the wasm linear memory
 *                    the runtime backs for that process.  Reported as the
 *                    process's vsize (stat field 23, status VmSize, maps) and
 *                    deliberately NOT billed as memory: it is a reservation
 *                    that only grows, and counting it is what made an idle
 *                    guest look like it was about to OOM.
 *
 *   resident         the 4 KiB pages the process has actually taken out of
 *                    the soft MMU's frame pool: x64_mmu_stat(23), "frames
 *                    handed out" (wasm/x64_mmu.c in the pinned x64lang
 *                    snapshot).  Frames are demand-paged guest memory, so an
 *                    idle 24 MiB `sh` reads ~2.3 MiB of RSS, not 24 MiB.
 *                    This is one number, served by /proc/<pid>/stat field 24
 *                    (rss, in pages), /proc/<pid>/status VmRSS and `top`'s
 *                    RSS column -- they are the same quantity now.
 *
 *   MemTotal         the frame pool of those same processes: x64_mmu_stat(28),
 *                    "frame capacity", × 4 KiB.  resident ≤ MemTotal by
 *                    construction (frameUsed cannot exceed the pool), and it
 *                    is a real bound: the guest's own allocator refuses to
 *                    hand out a frame it does not have.  Every guest process
 *                    is its own WebAssembly.Instance with its own pool, so the
 *                    machine total is the sum over the live set.
 *
 *   MemFree          MemTotal − resident, clamped at 0 (see info()).
 *
 * Per record, and a record that cannot run bills nothing:
 *
 *   reaped     the instance/linear memory was already dropped
 *              (adapter `_retireProcessMemory`), so 0 bytes, and it is not
 *              listed in /proc either.  This applies to any record whose
 *              runtime is retired, whatever its state string says.
 *   done       a `done` but un-reaped zombie: Linux tears the mm down at exit
 *              and reports no VmRSS for a zombie, so this file bills 0
 *              resident and 0 address space.  It stays listed in /proc -- a
 *              zombie has to be visible until the parent reaps it -- and it
 *              contributes 0 to resident and to MemTotal.
 *   replaced   an execve swapped the process object; the successor row is the
 *              live one.
 *
 * What is deliberately NOT counted: the wasm linear-memory reservation every
 * instance owns (~19 MiB for a freshly forked child that has not run an
 * instruction yet) and the module image, since neither is memory the process
 * has used.  A never-scheduled child therefore bills 0 resident, and (its MMU
 * not yet bootstrapped) 0 frame capacity.
 *
 * A guest built without the soft MMU has no frame counters to read: the honest
 * fallback is the address space itself, as both its resident and its bound (an
 * upper bound that never shrinks), so such a guest reports MemFree 0 -- this
 * runtime cannot tell which of its pages are spare.  The shipped x64 guest
 * always exports the MMU (`requireSoftMmu` can make a non-MMU artifact a boot
 * failure instead). */

/* x64_mmu_stat indices, from wasm/x64_mmu.c (the adapter's SOFT_MMU_STAT_INDEX
 * carries the same numbers; only these two are memory accounting). */
const MMU_STAT_FRAME_USED = 23;   /* frames handed out of the frame pool */
const MMU_STAT_FRAME_CAP = 28;    /* frames the pool can hold */

/* One `i64 x64_mmu_stat(i64)` counter for a process, or null when the instance
 * is gone ("retired", see _retireProcessMemory) or the guest exports no soft
 * MMU.  Read live on every accounting pass: `runtime.mmu.stats` is a snapshot
 * taken when the process became current, so it cannot price a process that has
 * been running since.  x64_mmu_stat is a pure switch over that instance's
 * globals (no import, no allocation), so calling it from a host syscall --
 * even re-entering the running instance -- cannot reorder or mutate guest
 * state. */
function procMmuStat(p, index) {
	const ex = p && p.exports;
	const stat = ex && ex.x64_mmu_stat;
	if (typeof stat !== 'function') return null;
	try {
		const v = Number(stat(BigInt(index)));
		return Number.isFinite(v) ? Math.max(0, v) : null;
	} catch { return null; }
}

/* The address space the runtime currently backs for `p` (0 for a record that
 * cannot run -- see the block above). */
function procAddressSpace(p) {
	if (!p || p.state === 'done' || p.reaped || p.state === 'replaced') return 0;
	try { return p.memory ? p.memory.buffer.byteLength : 0; } catch { return 0; }
}

/* All three memory numbers for one record:
 *
 *   vsize     address space (VmSize / stat field 23), never billed
 *   resident  demand-paged frames in use, else the address-space fallback
 *   total     the frame pool that bounds it, else the address-space fallback
 *
 * `total >= resident` holds per record: cap is floored at used, so a build
 * that reports one counter and not the other can never make the machine
 * accounting negative (the two reads are microseconds apart, and frameUsed
 * cannot legitimately exceed frameCap). */
function procMemory(p) {
	const vsize = procAddressSpace(p);
	if (vsize === 0) return { vsize: 0, resident: 0, total: 0 };
	const used = procMmuStat(p, MMU_STAT_FRAME_USED);
	const cap = procMmuStat(p, MMU_STAT_FRAME_CAP);
	if (used === null || cap === null) {
		/* No soft MMU: the address space is the only honest number we have.
		 * It is an upper bound, so this guest cannot report spare memory. */
		return { vsize, resident: vsize, total: vsize };
	}
	const resident = used * PAGE_SIZE;
	return { vsize, resident, total: Math.max(cap, used) * PAGE_SIZE };
}

export function createProcfs(runtime) {
	const bootMs = runtime.bootMs ?? Date.now();
	let loadAtMs = bootMs;
	const load = [0, 0, 0];

	function liveProcs() {
		const out = [];
		for (const p of runtime.processes.values()) {
			if (p.state === 'replaced' || p.reaped) continue;
			out.push(p);
		}
		out.sort((a, b) => a.pid - b.pid);
		return out;
	}
	function findProc(pid) {
		const p = runtime.processes.get(pid);
		if (!p || p.state === 'replaced' || p.reaped) return null;
		return p;
	}
	function commOf(p) {
		const raw = (p.execPath || p.argv?.[0] || '?').split('/').filter(Boolean).pop() || '?';
		return raw.replace(/[()\s]/g, '_').slice(0, 15);
	}
	function stateOf(p) {
		if (p.state === 'done') return 'Z';
		if (p.state === 'running') return p === runtime.currentProc ? 'R' : 'S';
		if (p.state === 'runnable') return 'R';
		return 'S';
	}
	function stateText(p) {
		const ch = stateOf(p);
		return `${ch} (${ch === 'R' ? 'running' : ch === 'Z' ? 'zombie' : 'sleeping'})`;
	}
	function startTicks(p) {
		const ms = (p.startNs ?? bootMs) - bootMs;
		return Math.max(0, Math.floor(ms / 10));
	}
	function uptimeSec() { return Math.max(0, (Date.now() - bootMs) / 1000); }
	function cpuSec() {
		let ns = 0;
		for (const p of runtime.processes.values()) {
			if (p.state !== 'replaced') ns += p.cpuNs || 0;
		}
		return ns / 1e9;
	}
	function loadAverages() {
		const now = Date.now();
		const dt = Math.max(0, (now - loadAtMs) / 1000);
		loadAtMs = now;
		let nr = 0;
		for (const p of runtime.processes.values()) {
			if (p.state === 'running' || p.state === 'runnable') nr++;
		}
		const step = (old, halfLife) => {
			const decay = dt > 0 ? Math.exp(-dt / halfLife) : 1;
			return old * decay + nr * (1 - decay);
		};
		load[0] = step(load[0], 60);
		load[1] = step(load[1], 300);
		load[2] = step(load[2], 900);
		return load;
	}
	/* MemTotal/MemFree over the same live set /proc lists (see the "memory
	 * accounting" block above): total is the frame pool the runtime holds for
	 * those processes, resident is the pages they actually use, and free is
	 * the difference with a documented clamp so a guest can never see a
	 * negative MemFree (frameUsed/frameCap are read microseconds apart, and a
	 * build that reports one without the other is floored per record, so the
	 * clamp is a safety net, not the normal path). */
	function info() {
		const live = liveProcs();
		let totalBytes = 0;
		let residentBytes = 0;
		for (const p of live) {
			const m = procMemory(p);
			totalBytes += m.total;
			residentBytes += m.resident;
		}
		return {
			uptimeSec: uptimeSec(),
			cpuSec: cpuSec(),
			loads: loadAverages(),
			totalBytes,
			residentBytes,
			freeBytes: Math.max(0, totalBytes - residentBytes),
			procs: live.length,
			created: Math.max(0, (runtime.nextPid ?? 1) - 1),
			lastPid: Math.max(0, (runtime.nextPid ?? 1) - 1),
		};
	}
	function meminfoText() {
		const i = info();
		const kb = (n) => Math.floor(n / 1024);
		return [
			`MemTotal:       ${kb(i.totalBytes)} kB`,
			`MemFree:        ${kb(i.freeBytes)} kB`,
			`MemAvailable:   ${kb(i.freeBytes)} kB`,
			'Buffers:        0 kB',
			'Cached:         0 kB',
			'SwapCached:     0 kB',
			'Active:         0 kB',
			'Inactive:       0 kB',
			'SwapTotal:      0 kB',
			'SwapFree:       0 kB',
			'Dirty:          0 kB',
			'Writeback:      0 kB',
			'Shmem:          0 kB',
			'SReclaimable:   0 kB',
			'AnonPages:      0 kB',
			'Mapped:         0 kB',
			'Slab:           0 kB',
		].join('\n') + '\n';
	}
	/* /proc/cpuinfo: one processor block (the guest is single-threaded, so
	 * there is exactly one) ended by a blank line, which is how Linux ends a
	 * processor block and therefore how `grep -c '^processor'` counts CPUs.
	 *
	 * Fields are printed only when the model justifies them:
	 *   - `cpu MHz` is omitted: a frequency would be invented, the lifter has
	 *     no clock. `bogomips` is printed as 0.00 because Linux computes it
	 *     from a boot calibration against a timer this model does not have --
	 *     a visible "not measured" rather than a fabricated number.
	 *   - `microcode` is omitted: it is MSR 0x8b, and MSR(5) is deliberately
	 *     not advertised.
	 *   - `cache_alignment`/`clflush size` are omitted: leaf 1 EBX bits 15:8
	 *     (CLFLUSH line size) are zero and CLFSH(19) is clear.
	 *   - `address sizes` is omitted: it comes from leaf 0x80000008, which is
	 *     past the modelled max extended leaf 0x80000001, so it answers 0.
	 *   - `physical id`/`core id`/`apicid` are omitted: there is no topology
	 *     leaf (0xb/4) and no APIC(9) in the model. `siblings`/`cpu cores` are
	 *     1 because the guest is exactly one processor.
	 *   - `wp` is not a CPUID bit (it is CR0.WP); long mode implies paging and
	 *     no lifted instruction can observe or clear CR0, so yes is the only
	 *     value describing this guest. `fpu_exception` likewise follows from
	 *     the x86-64 FPU exception model, not from a CPUID bit.
	 *   - `bugs` stays empty: the c6os shim has no bug-detection database, and
	 *     inventing spectre/meltdown rows for a host-less CPU would be noise. */
	function cpuinfoText() {
		const id = cpuIdentity();
		const flags = CPUID_FEATURE_FLAGS.filter((f) => ((cpuidWord(f.leaf, f.reg) >>> f.bit) & 1) === 1).map((f) => f.flag);
		return [
			'processor\t: 0',
			`vendor_id\t: ${CPUID_MODEL.vendorId}`,
			`cpu family\t: ${id.family}`,
			`model\t\t: ${id.model}`,
			`model name\t: ${CPU_MODEL_NAME}`,
			`stepping\t: ${id.stepping}`,
			'siblings\t: 1',
			'cpu cores\t: 1',
			`fpu\t\t: ${hasCpuidFeature('fpu') ? 'yes' : 'no'}`,
			'fpu_exception\t: yes',
			`cpuid level\t: ${CPUID_MODEL.maxBasicLeaf}`,
			'wp\t\t: yes',
			`flags\t\t: ${flags.join(' ')}`,
			'bugs\t\t:',
			'bogomips\t: 0.00',
		].join('\n') + '\n\n';
	}

	function statText() {
		const i = info();
		const totalTicks = Math.max(0, Math.floor(i.uptimeSec * USER_HZ));
		const userTicks = Math.min(totalTicks, Math.floor(i.cpuSec * USER_HZ));
		const idleTicks = Math.max(0, totalTicks - userTicks);
		let running = 0;
		let blocked = 0;
		for (const p of runtime.processes.values()) {
			if (p.state === 'running' || p.state === 'runnable') running++;
			else if (p.state === 'blocked') blocked++;
		}
		return [
			`cpu  ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
			`cpu0 ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
			`intr ${i.created} 0 0 0 0 0 0 0 0 0`,
			`ctxt ${i.created}`,
			`btime ${Math.floor(Date.now() / 1000 - i.uptimeSec)}`,
			`processes ${i.created}`,
			`procs_running ${running}`,
			`procs_blocked ${blocked}`,
		].join('\n') + '\n';
	}
	function statLine(p) {
		/* Field 23 is vsize (address space, bytes) and field 24 is rss
		 * (resident pages).  They used to be the same number -- the whole
		 * linear memory -- which is why every process in `top` claimed to use
		 * all of its reservation.  VmRSS/top are the RSS page count now. */
		const m = procMemory(p);
		const ticks = startTicks(p);
		const rssPages = Math.ceil(m.resident / PAGE_SIZE);
		const utime = Math.floor((p.cpuNs || 0) / 1e7);
		return [
			`${p.pid} (${commOf(p)}) ${stateOf(p)} ${p.ppid || 0}`,
			`${p.pid} ${p.pid} 0 -1 0`,
			'0 0 0 0 0 0 0 0',
			`20 0 1 0`,
			ticks,
			m.vsize,
			rssPages,
			`18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`,
		].join(' ');
	}
	function statusText(p) {
		/* VmSize keeps its meaning (the address space) and VmRSS now has the
		 * one every other file reports: demand-paged frames, not the whole
		 * buffer.  Field names are unchanged on purpose. */
		const m = procMemory(p);
		const kb = Math.floor(m.resident / 1024);
		const sizeKb = Math.floor(m.vsize / 1024);
		let fds = 0;
		try {
			if (runtime.kernel && runtime.kernel.exports && typeof runtime.kernel.exports.wasm_proc_fd_count === 'function') {
				fds = Number(runtime.kernel.exports.wasm_proc_fd_count(p.kernelSlot));
			}
		} catch { /* ignore */ }
		return [
			`Name:\t${commOf(p)}`,
			'Umask:\t0022',
			`State:\t${stateText(p)}`,
			`Tgid:\t${p.pid}`,
			'Ngid:\t0',
			`Pid:\t${p.pid}`,
			`PPid:\t${p.ppid || 0}`,
			'TracerPid:\t0',
			'Uid:\t0\t0\t0\t0',
			'Gid:\t0\t0\t0\t0',
			`FDSize:\t${fds}`,
			'Groups:\t',
			`VmSize:\t${sizeKb} kB`,
			`VmRSS:\t${kb} kB`,
			'VmData:\t0 kB',
			'VmStk:\t0 kB',
			'VmExe:\t0 kB',
			'VmLib:\t0 kB',
			'Threads:\t1',
			'SigQ:\t0/1024',
			'SigPnd:\t0000000000000000',
			'ShdPnd:\t0000000000000000',
			'SigBlk:\t0000000000000000',
			'SigIgn:\t0000000000000000',
			'SigCgt:\t0000000000000000',
			'CapInh:\t0000000000000000',
			'CapPrm:\t0000000000000000',
			'CapEff:\t0000000000000000',
			'CapBnd:\t0000000000000000',
			'Seccomp:\t0',
			'Cpus_allowed:\t1',
			'Cpus_allowed_list:\t0',
			'voluntary_ctxt_switches:\t0',
			'nonvoluntary_ctxt_switches:\t0',
		].join('\n') + '\n';
	}
	function cmdlineOf(p) {
		const argv = p.argv ?? [];
		if (!argv.length) return new Uint8Array(0);
		return new TextEncoder().encode(argv.join('\0') + '\0');
	}
	function netDevText() {
		return [
			'Inter-|   Receive                                                |  Transmit',
			' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
			'    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0',
		].join('\n') + '\n';
	}
	function dirNode(path, entries, inoPath) {
		return { kind: 'dir', ino: procIno(inoPath ?? path), entries: entries.map((e) => ({ name: e.name, d_type: e.d_type, ino: procIno(path + '/' + e.name) })) };
	}
	function fileNode(path, content) { return { kind: 'file', ino: procIno(path), content }; }
	function linkNode(path, target) { return { kind: 'link', ino: procIno(path), target }; }

	/* /proc/mounts: the image root plus whatever the mount layer reports.
	 * procfs does not own a mount table; it asks the fs it is running over
	 * (`runtime.fs`) through the optional `procMounts()` hook, so a host
	 * directory mounted at e.g. /mnt/usb appears here (and disappears on
	 * unmount) without procfs knowing what a host mount is.  An fs without the
	 * hook prints the single rootfs line, exactly as before. */
	function mountsText() {
		const lines = ['rootfs / rootfs rw,relatime 0 0'];
		const fs = runtime && runtime.fs;
		if (fs && typeof fs.procMounts === 'function') {
			const extra = fs.procMounts();
			if (Array.isArray(extra)) for (const line of extra) {
				if (typeof line === 'string' && line) lines.push(line);
			}
		}
		return lines.join('\n') + '\n';
	}

	const ROOT_FILES = ['uptime', 'meminfo', 'loadavg', 'version', 'stat', 'mounts', 'cpuinfo'];
	const PID_FILES = ['stat', 'status', 'cmdline', 'comm', 'maps'];
	const PID_LINKS = ['exe', 'cwd', 'root'];

	/* Does the image table carry a real row at `path`?  The fs may be a
	 * facade over the real ImageFs (see the adapter's _ttyFs), so walk
	 * the `inner` chain a few levels.  A real row always wins over
	 * synthesis: an image that ships /proc/<pid>/fd keeps its own
	 * directory and links, byte for byte. */
	function imageHas(path) {
		let cur = runtime.fs;
		for (let depth = 0; cur && depth < 4; depth++) {
			if (cur.nodes instanceof Map && cur.nodes.has(path)) return true;
			cur = cur.inner;
		}
		return false;
	}
	/* Open descriptors of `pid` for a synthesized fd directory, or
	 * null when synthesis is off (no runtime hook, or the image
	 * carries a real /proc/<pid>/fd row). */
	function fdDirOf(pid) {
		if (typeof runtime._procFdEntries !== 'function') return null;
		if (imageHas('/proc/' + pid + '/fd')) return null;
		return runtime._procFdEntries(pid);
	}

	function lookup(callerPid, guestPath, options = {}) {
		const follow = options.follow !== false;
		if (guestPath === '/proc') {
			const names = [
				{ name: 'self', d_type: 10 },
				{ name: 'thread-self', d_type: 10 },
				...ROOT_FILES.map((n) => ({ name: n, d_type: 8 })),
				{ name: 'net', d_type: 4 },
				...liveProcs().map((p) => ({ name: String(p.pid), d_type: 4 })),
			];
			const node = dirNode('/proc', names);
			return node;
		}
		if (!guestPath.startsWith('/proc/')) return null;
		const segs = guestPath.slice(6).split('/').filter(Boolean);
		if (!segs.length) return null;
		if (segs.length === 1 && ROOT_FILES.includes(segs[0])) {
			const path = '/proc/' + segs[0];
			const i = info();
			switch (segs[0]) {
				case 'uptime': {
					const idle = Math.max(0, i.uptimeSec - i.cpuSec);
					return fileNode(path, `${i.uptimeSec.toFixed(2)} ${idle.toFixed(2)}\n`);
				}
				case 'meminfo': return fileNode(path, meminfoText());
				case 'loadavg': {
					let running = 0;
					for (const p of runtime.processes.values()) if (p.state === 'running' || p.state === 'runnable') running++;
					return fileNode(path, `${i.loads.map((n) => n.toFixed(2)).join(' ')} ${running}/${i.procs} ${i.lastPid}\n`);
				}
				case 'version': return fileNode(path, 'Linux version 6.0.0-c6os-x64 (c6os@x64lang) #1 x86_64\n');
				case 'cpuinfo': return fileNode(path, cpuinfoText());
				case 'stat': return fileNode(path, statText());
				case 'mounts': return fileNode(path, mountsText());
				default: return null;
			}
		}
		if (segs[0] === 'net') {
			if (segs.length === 1) return dirNode('/proc/net', [{ name: 'dev', d_type: 8 }, { name: 'if_inet6', d_type: 8 }]);
			if (segs.length === 2 && segs[1] === 'dev') return fileNode('/proc/net/dev', netDevText());
			if (segs.length === 2 && segs[1] === 'if_inet6') return fileNode('/proc/net/if_inet6', '');
			return null;
		}
		if (segs[0] === 'self' || segs[0] === 'thread-self') {
			if (!callerPid) return null;
			if (segs.length === 1) {
				if (!follow) return linkNode('/proc/' + segs[0], String(callerPid));
				segs[0] = String(callerPid);
			} else {
				segs[0] = String(callerPid);
			}
		}
		if (!/^\d+$/.test(segs[0])) return null;
		const pid = Number(segs[0]);
		const p = findProc(pid);
		if (!p) return null;
		if (segs.length === 1) {
			const names = [...PID_LINKS.map((n) => ({ name: n, d_type: 10 })),
				...PID_FILES.map((n) => ({ name: n, d_type: 8 }))];
			/* The fd directory exists only as long as it would be
			 * synthesized (caller row, no real image row): listing a
			 * directory the lookup below cannot open would be a lie. */
			if (pid === callerPid && fdDirOf(pid) !== null) {
				names.push({ name: 'fd', d_type: 4 });
			}
			return dirNode(`/proc/${pid}`, names);
		}
		/* /proc/<pid>/fd[/<n>]: synthesized from the caller's own
		 * descriptor row (adapter _procFdTarget/_procFdEntries).
		 * Only the caller's pid is served, only a canonical decimal
		 * descriptor number is accepted ('01' or '-1' is not a name
		 * Linux would list), and a real image row at the fd directory
		 * or at the concrete link suppresses synthesis entirely.
		 * A closed descriptor answers null here, which the VFS turns
		 * into ENOENT.  Following a link redirects only to an
		 * absolute-path target; pipe:[...]/socket:[...] are link
		 * text, never paths to recurse into. */
		if (segs[1] === 'fd' && pid === callerPid &&
			(segs.length === 2 || segs.length === 3)) {
			const dirPath = `/proc/${pid}/fd`;
			if (segs.length === 2) {
				const open = fdDirOf(pid);
				if (open === null) return null;
				const entries = open.map((n) => ({ name: String(n), d_type: 10 }));
				return dirNode(dirPath, entries);
			}
			if (!/^(0|[1-9]\d*)$/.test(segs[2])) return null;
			if (imageHas(dirPath) || imageHas(dirPath + '/' + segs[2])) return null;
			if (typeof runtime._procFdTarget !== 'function') return null;
			const target = runtime._procFdTarget(pid, Number(segs[2]));
			if (target === null) return null;
			const path = dirPath + '/' + segs[2];
			if (follow && target.startsWith('/')) {
				return { kind: 'redirect', path: target };
			}
			return linkNode(path, target);
		}
		if (segs.length !== 2) return null;
		const name = segs[1];
		const path = `/proc/${pid}/${name}`;
		switch (name) {
			case 'stat': return fileNode(path, statLine(p));
			case 'status': return fileNode(path, statusText(p));
			case 'cmdline': return fileNode(path, cmdlineOf(p));
			case 'comm': return fileNode(path, commOf(p) + '\n');
			case 'maps': return fileNode(path, `00000000-${procAddressSpace(p).toString(16).padStart(8, '0')} rw-p 00000000 00:00 0 [wasm-memory]\n`);
			case 'exe': {
				const raw = p.execPath || p.argv?.[0] || '/bin/busybox';
				const target = String(raw).startsWith('/') ? String(raw) : '/bin/busybox';
				return follow ? { kind: 'redirect', path: target } : linkNode(path, target);
			}
			case 'cwd': {
				const target = runtime.fs && runtime.fs.cwdByPid ? (runtime.fs.cwdByPid.get(pid) ?? '/') : '/';
				return follow ? { kind: 'redirect', path: target } : linkNode(path, target);
			}
			case 'root':
				return follow ? { kind: 'redirect', path: '/' } : linkNode(path, '/');
			default: return null;
		}
	}
	return { lookup, info };
}
