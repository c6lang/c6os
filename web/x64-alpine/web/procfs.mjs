/* Prototype /proc provider for the x64 ImageFs (scratch, not repo code). */
const USER_HZ = 100;
const PAGE_SIZE = 4096;

function procIno(path) {
	let h = 2166136261;
	for (let i = 0; i < path.length; i++) {
		h ^= path.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0) & 0x7fffffff || 1;
}

function procMem(p) {
	try { return p.memory ? p.memory.buffer.byteLength : 0; } catch { return 0; }
}

export function createProcfs(runtime) {
	const bootMs = runtime.bootMs ?? Date.now();
	const memTotalBytes = runtime.memTotalBytes ?? 2 * 1024 * 1024 * 1024;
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
	function info() {
		const live = liveProcs();
		let resident = 0;
		for (const p of runtime.processes.values()) {
			if (p.state !== 'replaced') resident += procMem(p);
		}
		return {
			uptimeSec: uptimeSec(),
			cpuSec: cpuSec(),
			loads: loadAverages(),
			totalBytes: memTotalBytes,
			freeBytes: Math.max(0, memTotalBytes - resident),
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
		const mem = p.state === 'done' ? 0 : procMem(p);
		const ticks = startTicks(p);
		const rssPages = Math.ceil(mem / PAGE_SIZE);
		const utime = Math.floor((p.cpuNs || 0) / 1e7);
		return [
			`${p.pid} (${commOf(p)}) ${stateOf(p)} ${p.ppid || 0}`,
			`${p.pid} ${p.pid} 0 -1 0`,
			'0 0 0 0 0 0 0 0',
			`20 0 1 0`,
			ticks,
			mem,
			rssPages,
			`18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`,
		].join(' ');
	}
	function statusText(p) {
		const mem = p.state === 'done' ? 0 : procMem(p);
		const kb = Math.floor(mem / 1024);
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
			`VmSize:\t${kb} kB`,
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

	const ROOT_FILES = ['uptime', 'meminfo', 'loadavg', 'version', 'stat', 'mounts'];
	const PID_FILES = ['stat', 'status', 'cmdline', 'comm', 'maps'];
	const PID_LINKS = ['exe', 'cwd', 'root'];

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
				case 'stat': return fileNode(path, statText());
				case 'mounts': return fileNode(path, 'rootfs / rootfs rw,relatime 0 0\n');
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
		if (segs.length === 1) return dirNode(`/proc/${pid}`, [...PID_LINKS.map((n) => ({ name: n, d_type: 10 })), ...PID_FILES.map((n) => ({ name: n, d_type: 8 }))]);
		if (segs.length !== 2) return null;
		const name = segs[1];
		const path = `/proc/${pid}/${name}`;
		switch (name) {
			case 'stat': return fileNode(path, statLine(p));
			case 'status': return fileNode(path, statusText(p));
			case 'cmdline': return fileNode(path, cmdlineOf(p));
			case 'comm': return fileNode(path, commOf(p) + '\n');
			case 'maps': return fileNode(path, `00000000-${procMem(p).toString(16).padStart(8, '0')} rw-p 00000000 00:00 0 [wasm-memory]\n`);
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
