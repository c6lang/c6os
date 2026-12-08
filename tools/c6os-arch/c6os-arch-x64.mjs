/* SPDX-License-Identifier: MIT */
/*
 * c6os-arch-x64.mjs — the native x86-64 end of the c6os arch layer
 * (docs/c6os-arch.md §3 contract v1, §4.3 x64).
 *
 * This end does not simulate anything: `run()` shells out to `make`, builds a
 * real boot disk (`build/x86/<name>-disk.img`) out of the same `kernel/*.c6`
 * sources the other ends compile, boots it under qemu-system-x86_64 and hands
 * back the bytes the kernel wrote to the serial port. No marker in that output
 * means no evidence — nothing here is synthesised.
 *
 * DEFAULT MODE is `alpine`, because it is the only x64 mode that shows both
 * halves of the acceptance story at once: 25 `kernel/*.c6` sources really
 * compiled into the image (the kernel core 6 linked by the base `X86S_C6` list
 * plus the VFS 7 + protocol-stack 12 that `make x86-alpine` adds, C6OS_VFS=1 /
 * C6OS_NET=1) AND a real Alpine userland running through c6os-linux-abi
 * (`linuxAbi.used:true`). `sched` uses the kernel but has no userland
 * (`linuxAbi.used:false`); `user` exercises int 0x80 but links no `kernel/*.c6`
 * at all. Both stay available as the fast regression modes, and the ISO mode's
 * list is the full 25 (the same files the ISO links), so `describe()`,
 * `kernelSourcesByMode.alpine` and one alpine run's evidence agree, and the
 * four-end reuse table sees `kernel/tick.c6` in every end.
 *
 * Baseline facts measured on this machine (2026-12-08, before this module):
 *   - `make x86-sched` + qemu prints `c6os x86 sched test`, `order: ABab`,
 *     `PASS: x86 sched`.  This is the fast mode (kernel only, no userland).
 *   - `make x86-user` used to fail to LINK: `sys.o`/`sig.o` reference
 *     `lx_ptrace`, and the `user` object list in the Makefile lacked
 *     `$(X86S_DIR)/obj/ptrace.o` while `linux/ptrace.c` already existed.  The
 *     fix belongs to the Makefile (a parallel worker owns it), so this module
 *     never touches it: `plan()`/`run()` read the Makefile text on every call
 *     and report `EBASELINE` while the object list still lacks that entry.
 *     Once the fix landed (it is in as of this writing) the same code path
 *     sees `ptrace.o` and reports no blocker — nothing is hard-coded either way.
 *   - `make x86` (the hello/IR target) is broken by current c6c defaults
 *     (`c6_` prefix + bundled runtime) and is OUT OF SCOPE here; the sched/user
 *     disk path uses the `--emit-ctu` route and is unaffected.
 *   - qemu (8.2) never exits by itself for these tests (the kernel ends in
 *     `hlt`): after the marker is seen this module SIGTERMs it and records
 *     that, instead of waiting for an exit that will not come.
 *
 * The boot chain of a disk image is
 *   port/x86_64/boot16.S   _boot      (16-bit MBR: int13h reads the flat image)
 *   port/x86_64/stage1.S   _start     (32-bit: identity map, PAE, long mode)
 *   port/x86_64/stage2.S   _start64   (clears .bss, calls os_main)
 * `port/x86_64/boot.S` (`_start`, multiboot1) is the entry of record but is not
 * wired into any Makefile target today, so `describe().entry` names it while
 * `describe().entryChain` spells out what qemu actually executes.
 *
 * CLI: node tools/c6os-arch/c6os-arch-x64.mjs --describe|--plan[=mode]|--run[=mode] [--json]
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const id = 'c6os-arch-x64';
export const contract = 1;
export const kind = 'native';
export const runtime = 'x86_64-elf';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Repo root of this module (tools/c6os-arch/ -> ../..). Tests override `root`. */
export const ROOT = path.resolve(HERE, '..', '..');

/** Truncation budget for `boot.output` (docs §3.4: 8 KiB). */
const OUTPUT_LIMIT = 8 * 1024;

/*
 * The contract module is owned by a parallel worker (web/x64-alpine/web/
 * c6os-arch-contract.mjs). It is browser-safe and may be absent while the two
 * units are in flight, so it is imported best-effort: when it is there its
 * ArchError gives us the shared typed error, when it is not we keep the same
 * shape locally. Never create that file from here.
 */
let ContractArchError = null;
try {
	const mod = await import('../../web/x64-alpine/web/c6os-arch-contract.mjs');
	if (typeof mod.ArchError === 'function') ContractArchError = mod.ArchError;
} catch {
	ContractArchError = null;
}

/** Local typed error used when the shared contract module is not on disk yet. */
export class X64Error extends Error {
	constructor(code, message) {
		super(`${code}: ${message}`);
		this.name = 'X64Error';
		this.code = code;
	}
}

function archError(code, message) {
	return ContractArchError ? new ContractArchError(code, message) : new X64Error(code, message);
}

/* ------------------------------------------------------------------ modes -- */

/*
 * One record per boot mode. `make` is the exact target (read out of the
 * Makefile: `x86-sched`, `x86-user`, `x86-alpine`), `image` the disk/ISO that
 * target writes, `markers` what the kernel is expected to print. `required`
 * is what decides ran/ok; `markers` is what gets recorded.
 */
const MODE_SPECS = {
	sched: {
		id: 'sched',
		description: 'make x86-sched -> build/x86/sched-disk.img -> qemu: 内核自带 task 交换机（c6os x86 sched test / order: ABab / PASS: x86 sched）',
		make: ['x86-sched'],
		image: 'build/x86/sched-disk.img',
		minBytes: 512 * 1024,
		required: ['PASS: x86 sched'],
		markers: ['c6os x86 sched test', 'order: ABab', 'PASS: x86 sched'],
		linuxAbiUsed: false,
		iso: false,
	},
	user: {
		id: 'user',
		description: 'make x86-user（LINUX_ABI=1）-> build/x86/user-disk.img -> qemu: 手工 blob 进 ring3，经 int 0x80 退出（hello from ring3）',
		make: ['x86-user'],
		image: 'build/x86/user-disk.img',
		minBytes: 512 * 1024,
		required: ['hello from ring3'],
		markers: [
			'c6os linux-abi L1: ring3 bring-up',
			'mmu: ok',
			'arch: gdt/tss/int80 ok',
			'entering ring3',
			'hello from ring3',
		],
		linuxAbiUsed: true,
		iso: false,
	},
	alpine: {
		id: 'alpine',
		description: 'make x86-alpine（Alpine minirootfs initramfs + CD 引导）-> build/x86/alpine/alpine.iso -> qemu -cdrom：Alpine BusyBox 跑在 c6os-linux-abi 上（alpine-M12-* 标记）',
		make: ['x86-alpine'],
		image: 'build/x86/alpine/alpine.iso',
		data: 'build/x86/alpine/data.img',
		minBytes: 256 * 1024,
		required: ['alpine-M12-alive', 'alpine-M12-done'],
		markers: ['alpine-M12-alive', 'm12ok', 'alpine-cd-ok', 'alpine-M12-done'],
		linuxAbiUsed: true,
		iso: true,
	},
};

export const MODE_IDS = ['sched', 'user', 'alpine'];

/**
 * The acceptance default of this end. `alpine` is the only x64 mode that puts
 * both on the table: the 25 `kernel/*.c6` sources it compiles and a real Alpine
 * userland riding c6os-linux-abi. `sched` (kernel only, no userland) and `user`
 * (int 0x80, no `kernel/*.c6`) remain the explicit fast modes.
 */
export const DEFAULT_MODE = 'alpine';

/** The three boot modes with a one-line description each (docs §4.3). */
export function modes() {
	return MODE_IDS.map((mid) => {
		const spec = MODE_SPECS[mid];
		return {
			id: spec.id,
			description: spec.description,
			make: spec.make.slice(),
			image: spec.image,
			markers: spec.required.slice(),
			linuxAbiUsed: spec.linuxAbiUsed,
			toString: () => spec.id,
		};
	});
}

function modeSpec(mode) {
	const spec = MODE_SPECS[mode];
	if (!spec) {
		throw archError('EBADMODE', `unknown x64 mode '${mode}'（可用：${MODE_IDS.join(' / ')}）`);
	}
	return spec;
}

/* ------------------------------------------------------------ makefile io -- */

function readMakefile(root) {
	return fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
}

function uniq(list) {
	return [...new Set(list)];
}

/**
 * Lines of the `ifeq (...)` block starting at `startRe`, up to its matching
 * `endif`. Only the nesting used by this Makefile is handled (the blocks we
 * read are flat), and `null` means "the block is not there".
 */
function makeBlock(text, startRe) {
	const lines = text.split('\n');
	const from = lines.findIndex((line) => startRe.test(line));
	if (from < 0) return null;
	let depth = 0;
	const out = [];
	for (let i = from; i < lines.length; i++) {
		const line = lines[i];
		if (i > from) {
			if (/^if(eq|neq|def|ndef)\b/.test(line)) depth += 1;
			if (/^endif\b/.test(line)) {
				if (depth === 0) break;
				depth -= 1;
			}
		}
		out.push(line);
	}
	return out.join('\n');
}

/** Join a make assignment with its `\` continuations, return the tokens. */
function assignmentTokens(lines, startIndex) {
	const tokens = [];
	for (let i = startIndex; i < lines.length; i++) {
		const line = lines[i];
		const continued = /\\\s*$/.test(line);
		for (const token of line.replace(/\\\s*$/, '').split(/\s+/)) {
			if (token) tokens.push(token);
		}
		if (!continued) break;
	}
	return tokens;
}

const KERNEL_C6_RE = /^kernel\/[A-Za-z0-9_.\-/]*\.c6$/;

/**
 * The `kernel/*.c6` files the Makefile really compiles into the sched kernel:
 * the unconditional `X86S_C6 := $(X86S_MAIN) kernel/task.c6 ...` assignment
 * (default build, C6OS_VFS=0 / C6OS_NET=0). Parsed on every call, with the
 * documented list as a last-resort fallback if the Makefile shape changes.
 */
export function parseKernelSources(root = ROOT) {
	const fallback = [
		'kernel/task.c6',
		'kernel/tick.c6',
		'kernel/timer.c6',
		'kernel/log.c6',
		'kernel/panic.c6',
		'kernel/timeout.c6',
	];
	let text;
	try {
		text = readMakefile(root);
	} catch {
		return fallback;
	}
	const lines = text.split('\n');
	const start = lines.findIndex((line) => /^X86S_C6\s*:=\s*/.test(line));
	if (start < 0) return fallback;
	const found = assignmentTokens(lines, start).filter((token) => KERNEL_C6_RE.test(token));
	return found.length > 0 ? uniq(found) : fallback;
}

/**
 * The extra `kernel/*.c6` the Makefile adds under `ifeq ($(C6OS_VFS),1)` /
 * `ifeq ($(C6OS_NET),1)`. `make x86-alpine` passes both, so the alpine ISO
 * compiles these on top of the sched list — reporting them keeps the reuse
 * table honest instead of pretending all modes compile the same set.
 */
export function parseConditionalKernelSources(root = ROOT) {
	const out = { vfs: [], net: [] };
	let text;
	try {
		text = readMakefile(root);
	} catch {
		return out;
	}
	const lines = text.split('\n');
	let current = null;
	let depth = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const open = /^ifeq \(\$\(C6OS_(VFS|NET)\),1\)\s*$/.exec(line);
		if (open) {
			current = open[1].toLowerCase();
			depth = 0;
			continue;
		}
		if (current) {
			// The VFS block nests a `ifneq (...)`/`endif` pair of its own; only
			// the endif that closes the C6OS block ends the block.
			if (/^if(eq|neq|def|ndef)\b/.test(line)) depth += 1;
			else if (/^endif\b/.test(line)) {
				if (depth === 0) {
					current = null;
					continue;
				}
				depth -= 1;
			}
			if (/^X86S_C6\s*\+=\s*/.test(line)) {
				out[current].push(...assignmentTokens(lines, i).filter((token) => KERNEL_C6_RE.test(token)));
			}
		}
	}
	out.vfs = uniq(out.vfs);
	out.net = uniq(out.net);
	return out;
}

/**
 * Per-mode `kernel/*.c6` list, as derived from the Makefile.
 *
 * `alpine` is 25: the base `X86S_C6` list (kernel core 6, always assigned) plus
 * the VFS (`C6OS_VFS=1`, 7) and NET (`C6OS_NET=1`, 12) sets `make x86-alpine`
 * adds. The ISO really links the core too, so returning only the conditional
 * extras would under-report the image.
 */
export function kernelSourcesForMode(mode, root = ROOT) {
	const spec = modeSpec(mode);
	if (mode === 'user') {
		// `X86S_C6 := $(X86S_MAIN)` for X86S_NAME=user: the L1 image links the
		// personality (linux/*.c), no kernel/*.c6 at all.
		return [];
	}
	if (spec.iso) {
		// Base X86S_C6 (core 6) + the VFS/NET sets the alpine target passes.
		const extra = parseConditionalKernelSources(root);
		return uniq([...parseKernelSources(root), ...extra.vfs, ...extra.net]);
	}
	return parseKernelSources(root);
}

/**
 * Every `kernel/*.c6` this END compiles across its modes: `user` adds none, and
 * `alpine` is now the superset (core 6 + VFS 7 + NET 12 = 25), so the union is
 * just the alpine list.
 *
 * `describe().kernelSources` reports this end-wide union, not one mode's slice:
 * the cross-end reuse table (docs §5, `reuseReport`) intersects the four ends,
 * and the x64 end must show up as compiling `kernel/tick.c6` (browser/node/s3
 * do in their single build, x64 in every kernel mode) or the four-end
 * `sharedByAll` comes out empty for no good reason. Per-mode truth stays in
 * `kernelSourcesForMode()` and `kernelSourcesByMode`.
 */
export function kernelSourcesForEnd(root = ROOT) {
	return uniq([...parseKernelSources(root), ...kernelSourcesForMode('alpine', root)]);
}

/**
 * `port/x86_64/*` sources the Makefile compiles into stage2 for this port:
 * every `$(X86S_DIR)/obj/<name>.o: port/x86_64/<file>` rule.
 */
export function parsePortSources(root = ROOT) {
	let text;
	try {
		text = readMakefile(root);
	} catch {
		return [];
	}
	const re = /\$\(X86S_DIR\)\/obj\/[A-Za-z0-9_.]+\.o:\s*(port\/x86_64\/[A-Za-z0-9_.]+)/g;
	const out = [];
	for (const match of text.matchAll(re)) out.push(match[1]);
	return uniq(out);
}

/** Boot chain + the port sources the image links (docs §3.2 `portLayer`). */
const BOOT_CHAIN = [
	// entry of record (multiboot1; not wired into a target today)
	'port/x86_64/boot.S',
	'port/x86_64/link.ld',
	// the chain qemu actually runs for a disk image
	'port/x86_64/boot16.S',
	'port/x86_64/stage1.S',
	'port/x86_64/stage1.ld',
	'port/x86_64/stage2.S',
	'port/x86_64/stage2.ld',
	// CD/ISO boot sector (alpine mode)
	'port/x86_64/cd0.S',
];

export function portLayer(root = ROOT) {
	return uniq([...BOOT_CHAIN, ...parsePortSources(root)]);
}

/**
 * Does the `ifeq ($(X86S_NAME),user)` object list carry ptrace.o?
 * `known:false` means the block was not found at all (Makefile reshaped).
 */
export function userObjectList(root = ROOT) {
	const text = readMakefile(root);
	const block = makeBlock(text, /^ifeq \(\$\(X86S_NAME\),user\)\s*$/);
	if (block == null) return { known: false, hasPtrace: false, block: null };
	return { known: true, hasPtrace: /\/obj\/ptrace\.o\b/.test(block), block };
}

/* ---------------------------------------------------------------- tools --- */

/** Which resolver: first executable `name` on PATH (absolute path or null). */
export function resolveTool(name, envPath = process.env.PATH ?? '') {
	for (const dir of envPath.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, name);
		try {
			const st = fs.statSync(candidate);
			if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
		} catch {
			/* keep looking */
		}
	}
	return null;
}

const QEMU_NAME = 'qemu-system-x86_64';

function defaultQemu() {
	return resolveTool(QEMU_NAME) ?? (fs.existsSync('/usr/bin/qemu-system-x86_64') ? '/usr/bin/qemu-system-x86_64' : null);
}

/* ------------------------------------------------------------- describe --- */

/**
 * Pure descriptor (docs §3.2): reads the Makefile and the tree, never spawns a
 * process and never writes. `options.root` overrides the repo root.
 */
export function describe(options = {}) {
	const root = options.root ?? ROOT;
	// End-wide union (alpine = core 6 + VFS 7 + NET 12 = 25): the four-end reuse
	// table intersects descriptors, so this end has to show the core it builds.
	const endSources = kernelSourcesForEnd(root);
	const schedSources = parseKernelSources(root);
	const alpineSources = kernelSourcesForMode('alpine', root);
	const userSources = kernelSourcesForMode('user', root);
	return {
		id,
		contract,
		kind,
		runtime,
		entry: 'port/x86_64/boot.S:_start',
		// What qemu really executes for a disk image. `entry` above is the
		// documented entry of record; boot.S (multiboot) is not referenced by any
		// Makefile target today, the flat-image chain below is what boots.
		entryChain: [
			'port/x86_64/boot16.S:_boot',
			'port/x86_64/stage1.S:_start',
			'port/x86_64/stage2.S:_start64',
			'os_main',
		],
		portLayer: portLayer(root),
		// 本端各模式的并集（alpine 已是超集：内核核心 6 + VFS 7 + NET 12 = 25）。
		kernelSources: endSources,
		kernelSourcesByMode: {
			sched: schedSources,
			user: userSources,
			alpine: alpineSources,
		},
		linuxAbi: {
			supported: true,
			entry: 'int 0x80',
			guest: 'alpine-busybox',
			reason: '',
		},
		capabilities: {
			tty: true,
			fs: true,
			net: true,
			cache: false,
			clock: true,
			process: true,
			build: true,
		},
		requires: {
			tools: ['make', QEMU_NAME],
			artifacts: [
				'port/x86_64/boot.S',
				'port/x86_64/boot16.S',
				'port/x86_64/stage1.S',
				'port/x86_64/stage2.S',
			],
		},
		modes: MODE_IDS.slice(),
		notes: {
			defaultMode: DEFAULT_MODE,
			defaultModeReason:
				'alpine 是唯一同时展示两件事的 x64 模式：单次 make x86-alpine 真的编 25 个 kernel/*.c6（基础 X86S_C6 的内核核心 6 + C6OS_VFS=1 的 7 + C6OS_NET=1 的 12），且真实 Alpine 用户态经 c6os-linux-abi 跑起来（linuxAbi.used:true）。sched 只用内核核心不带用户态（used:false），user 只跑 int 0x80 而不编 kernel/*.c6。',
			coldCache:
				'alpine 首次运行需要网络：下载 Alpine minirootfs（3.5 MB tarball）与 curl 依赖闭包，冷缓存下 make x86-alpine 明显更慢；缓存就绪后本机约 25 s 一轮（含 qemu 启动与整套脚本文本）。',
			fastModes:
				'--mode=sched（约 1 s，内核 task 交换机）与 --mode=user（ring3 / int 0x80）是快速回归路径，可以随时显式选择；它们不是默认验收口径。',
			points: [
				'快路径（非默认）：make x86-sched -> build/x86/sched-disk.img，qemu 串口打印 c6os x86 sched test / order: ABab / PASS: x86 sched（本机 2026-12-08 实测）。',
				'默认模式 alpine：make x86-alpine -> build/x86/alpine/alpine.iso（13.3 MB，Alpine 3.20 minirootfs initramfs + CD 引导）-> qemu -cdrom，串口打出 alpine-M12-alive / m12ok / alpine-cd-ok / alpine-M12-done。',
				'make x86-user：Makefile 的 X86S_NAME=user 对象表曾漏 $(X86S_DIR)/obj/ptrace.o（sys.o/sig.o 引用 lx_ptrace 于 linux/ptrace.c）；plan()/run() 每次现场读 Makefile 判定，缺则该模式带 EBASELINE。',
				'make x86（hello IR 目标）走 --emit-llvm 老路径，被当前 c6c 默认（c6_ 前缀 + 自带运行库）打断，不在本模块范围：本端只用 --emit-ctu 的 sched/user/alpine 磁盘/ISO 路径。',
				'qemu 不会自己退出（内核 hlt 停住）：看到标记后发 SIGTERM，evidence.boot.killed 记录这一点。',
				'linuxAbi：sched 模式没有用户态（used:false）；user 模式跑 port/x86_64/userblob.S 里的手工 blob 进 ring3；alpine 模式跑真实 Alpine minirootfs（kind: alpine-busybox）。',
				'net：port 层有 e1000.c，make x86-alpine 以 C6OS_NET=1 把 kernel/net/* 编进镜像；sched/user 默认 C6OS_NET=0，不带网卡。',
				'kernelSources = 本端各模式真正编译过的 kernel/*.c6 并集 = alpine 的 25：内核核心 6（task/tick/timer/log/panic/timeout）+ C6OS_VFS=1 的 7 + C6OS_NET=1 的 12；sched 就是那 6 个核心，user 为 0（X86S_C6 := $(X86S_MAIN)）。kernelSourcesByMode 给每个模式的真实清单，跨端复用表（docs §5）用并集。',
				'alpine 模式的两步（make x86-alpine + qemu -cdrom）也由 make check-alpine 驱动；本模块自己跑这两步，以便把串口字节直接抓进证据（check-alpine 把 qemu 输出 tee 进 /tmp/check-alpine.log）。',
			],
		},
	};
}

/* ---------------------------------------------------------------- plan ---- */

function qemuArgsFor(spec) {
	if (spec.iso) {
		return [
			'-m', '256M',
			'-cdrom', spec.image,
			'-boot', 'd',
			'-drive', `format=raw,file=${spec.data},if=ide`,
			'-nographic',
			'-serial', 'stdio',
			'-monitor', 'none',
			'-no-reboot',
			'-nic', 'user,model=e1000',
		];
	}
	return [
		'-m', '256M',
		'-drive', `format=raw,file=${spec.image},if=ide`,
		'-boot', 'c',
		'-nographic',
		'-serial', 'stdio',
		'-monitor', 'none',
		'-no-reboot',
	];
}

/** The qemu argv for a mode (single source of truth for plan() and run()). */
export function qemuArgs(mode = DEFAULT_MODE) {
	return qemuArgsFor(modeSpec(mode));
}

/**
 * What it would take to boot this mode here: the two commands, the artifacts
 * they write and the environment blockers (docs §3.3). Never spawns anything.
 * `mode` defaults to DEFAULT_MODE (alpine, the acceptance default).
 */
export function plan({ mode = DEFAULT_MODE, root = ROOT } = {}) {
	const spec = modeSpec(mode);
	const blockers = [];
	const make = resolveTool('make');
	const qemu = defaultQemu();

	if (!make) {
		blockers.push({
			code: 'EMAKE',
			reason: '找不到 make：x86 磁盘镜像由 Makefile 构建（make x86-sched / x86-user / x86-alpine），没有 make 就没有镜像。',
		});
	}
	if (!qemu) {
		blockers.push({
			code: 'EQEMU',
			reason: `${QEMU_NAME} 不在 PATH 里：裸机启动这一端只能靠 qemu 跑（缺它就无法给出串口证据）。`,
		});
	}

	if (mode === 'user') {
		const list = userObjectList(root);
		if (!list.known) {
			blockers.push({
				code: 'EBASELINE',
				reason: 'Makefile 里找不到 `ifeq ($(X86S_NAME),user)` 的对象表：无法判定 ptrace.o 是否已经补上（不要在 x64 端伪造 plan）。',
			});
		} else if (!list.hasPtrace) {
			blockers.push({
				code: 'EBASELINE',
				reason: 'Makefile 的 X86S_NAME=user 对象表仍缺 $(X86S_DIR)/obj/ptrace.o：sys.o/sig.o 引用的 lx_ptrace（linux/ptrace.c 已实现）会链接失败，make x86-user 出不了 user-disk.img。修法在前置修复的 Makefile 单元（对象表补一项），本端不碰 Makefile。',
			});
		}
	}

	const steps = [
		{
			name: 'build',
			cmd: 'make',
			args: spec.make.slice(),
			cwd: root,
			writes: spec.iso ? [spec.image, spec.data] : [spec.image],
		},
		{
			name: 'boot',
			cmd: qemu ?? QEMU_NAME,
			args: qemuArgsFor(spec),
			cwd: root,
			writes: [],
		},
	];

	const artifacts = [{ path: spec.image, minBytes: spec.minBytes, optional: false }];
	if (spec.iso) artifacts.push({ path: spec.data, minBytes: 128 * 1024, optional: false });

	return { arch: id, contract, mode, steps, artifacts, blockers };
}

/* ----------------------------------------------------------------- run ---- */

function sha256File(file) {
	return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function statOrNull(file) {
	try {
		return fs.statSync(file);
	} catch {
		return null;
	}
}

function tail(text, limit = OUTPUT_LIMIT) {
	const clean = text.replace(/\r/g, '');
	if (clean.length <= limit) return { text: clean, truncated: false, bytes: clean.length };
	return { text: clean.slice(clean.length - limit), truncated: true, bytes: clean.length };
}

/**
 * Spawn a child, capture stdout+stderr, enforce a timeout (SIGTERM, then
 * SIGKILL). Never rejects: failures come back in the result object so they can
 * be turned into an evidence `reason`.
 */
function spawnCapture({ cmd, args, cwd, timeoutMs, onData = null }) {
	return new Promise((resolve) => {
		const started = Date.now();
		let output = '';
		let settled = false;
		let timedOut = false;
		let child;
		let timer = null;
		let hardTimer = null;

		const finish = (extra) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (hardTimer) clearTimeout(hardTimer);
			resolve({
				output,
				exitCode: extra.exitCode ?? null,
				signal: extra.signal ?? null,
				error: extra.error ?? null,
				timedOut,
				ms: Date.now() - started,
			});
		};

		try {
			child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (error) {
			finish({ error });
			return;
		}

		const onChunk = (chunk) => {
			output += chunk.toString('utf8');
			if (onData) onData(output);
		};
		child.stdout.on('data', onChunk);
		child.stderr.on('data', onChunk);
		child.on('error', (error) => finish({ error }));
		child.on('close', (code, signal) => finish({ exitCode: code, signal }));

		timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill('SIGTERM');
			} catch {
				/* already gone */
			}
			hardTimer = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					/* already gone */
				}
				finish({});
			}, 4000);
		}, Math.max(1, timeoutMs));
	});
}

/**
 * Boot qemu and stop it as soon as every required marker is on the serial
 * line. qemu would sit in `hlt` forever, so a marker-triggered SIGTERM is the
 * normal end of a successful boot — not an error.
 */
function bootQemu({ cmd, args, cwd, deadline, spec }) {
	return new Promise((resolve) => {
		const started = Date.now();
		let output = '';
		let markers = [];
		let stopReason = null;
		let settled = false;
		let child = null;
		let deadlineTimer = null;
		let hardTimer = null;

		const clean = () => output.replace(/\r/g, '');

		const finish = (extra = {}) => {
			if (settled) return;
			settled = true;
			if (deadlineTimer) clearTimeout(deadlineTimer);
			if (hardTimer) clearTimeout(hardTimer);
			resolve({
				output,
				markers,
				stopReason,
				exitCode: extra.exitCode ?? null,
				signal: extra.signal ?? null,
				error: extra.error ?? null,
				ms: Date.now() - started,
			});
		};

		const stop = (reason) => {
			if (stopReason !== null) return;
			stopReason = reason;
			if (!child || child.exitCode !== null || child.signalCode !== null) {
				finish({});
				return;
			}
			try {
				child.kill('SIGTERM');
			} catch {
				/* already gone */
			}
			// qemu normally honours SIGTERM at once; do not hang if it does not.
			hardTimer = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					/* already gone */
				}
				finish({});
			}, 6000);
		};

		try {
			child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (error) {
			finish({ error });
			return;
		}

		const scan = () => {
			if (stopReason !== null) return;
			const text = clean();
			markers = spec.markers.filter((marker) => text.includes(marker));
			if (spec.required.every((marker) => text.includes(marker))) stop('marker');
		};

		const onChunk = (chunk) => {
			output += chunk.toString('utf8');
			scan();
		};
		child.stdout.on('data', onChunk);
		child.stderr.on('data', onChunk);
		child.on('error', (error) => finish({ error }));
		child.on('close', (code, signal) => finish({ exitCode: code, signal }));

		deadlineTimer = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()));
	});
}

function emptyEvidence(mode, reason, checks = []) {
	return {
		arch: id,
		contract,
		mode,
		ran: false,
		ok: false,
		kernel: { source: 'native', artifact: MODE_SPECS[mode]?.image ?? null, sha256: null, bytes: 0, sources: [], sourcesScope: 'mode' },
		linuxAbi: {
			supported: true,
			used: mode !== 'sched',
			entry: 'int 0x80',
			guest: null,
			marker: null,
		},
		boot: { markers: [], output: '', ms: 0 },
		checks,
		exitCode: 1,
		reason,
		commands: [],
	};
}

/**
 * Really boot the x64 end (docs §3.4).
 *
 * `make <target>` builds the image, qemu boots it, the kernel prints the
 * marker, qemu is terminated, evidence is returned. Options:
 *   mode       'alpine' (default: kernel sources + linux ABI together) |
 *              'sched' (fast, kernel only) | 'user' (fast, ring3/int 0x80)
 *   timeoutMs  whole-run budget (build + boot), default 180 s
 *   qemu       override the qemu executable path
 *   keepLog    also write the raw log to build/c6os-arch/x64-<mode>.log
 *   quiet      no progress on stderr (evidence is identical)
 *   root       repo root override
 * Missing qemu (or an unbuildable image) is NOT thrown: it comes back as
 * `ran:false, ok:false` with an actionable `reason` (EQEMU / EBUILD / ...).
 */
export async function run({
	mode = DEFAULT_MODE,
	timeoutMs = 180000,
	qemu = undefined,
	keepLog = false,
	quiet = false,
	root = ROOT,
} = {}) {
	const spec = modeSpec(mode); // unknown mode -> typed EBADMODE refusal
	const started = Date.now();
	const deadline = started + Math.max(1000, timeoutMs);
	const commands = [];
	const log = (line) => {
		if (!quiet) process.stderr.write(`[c6os-arch-x64] ${line}\n`);
	};

	const qemuPath = qemu === undefined ? defaultQemu() : qemu;
	if (!qemuPath) {
		return emptyEvidence(mode, `EQEMU: 找不到 ${QEMU_NAME}（PATH 里没有，/usr/bin 下也没有）：裸机启动只能靠 qemu，缺它无法给出串口证据。`, [
			{ name: 'qemu', ok: false, detail: `${QEMU_NAME} not found` },
		]);
	}

	const checks = [];
	const makeBin = resolveTool('make') ?? 'make';

	/* ---- 1. build the boot artifact ---------------------------------- */
	log(`make ${spec.make.join(' ')} (cwd ${root})`);
	const build = await spawnCapture({
		cmd: makeBin,
		args: spec.make,
		cwd: root,
		timeoutMs: Math.max(1000, deadline - Date.now()),
	});
	commands.push({
		cmd: 'make',
		args: spec.make.slice(),
		cwd: root,
		exitCode: build.exitCode,
		signal: build.signal,
		ms: build.ms,
	});
	checks.push({
		name: 'build',
		ok: build.exitCode === 0 && !build.timedOut && !build.error,
		detail: `make ${spec.make.join(' ')} -> exit ${build.exitCode}${build.signal ? ` signal ${build.signal}` : ''} in ${build.ms} ms`,
	});

	const artifactAbs = path.join(root, spec.image);
	const artifactStat = statOrNull(artifactAbs);
	const artifactOk = Boolean(artifactStat) && artifactStat.size >= spec.minBytes;
	checks.push({
		name: 'artifact',
		ok: artifactOk,
		detail: artifactStat
			? `${spec.image}: ${artifactStat.size} B (>= ${spec.minBytes} B)`
			: `${spec.image}: missing`,
	});

	if (build.timedOut) {
		return finishEvidence({
			spec,
			checks,
			commands,
			artifactAbs,
			artifactStat,
			ran: false,
			reason: `ETIMEOUT: make ${spec.make.join(' ')} 在 ${Math.round(build.ms / 1000)} s 内没结束（整轮预算 ${timeoutMs} ms）。`,
			boot: { markers: [], output: tail(build.output).text, ms: build.ms, truncated: tail(build.output).truncated },
			root,
			quiet,
			keepLog,
			buildOutput: build.output,
		});
	}

	if (build.exitCode !== 0 || !artifactOk) {
		const why = build.exitCode !== 0
			? `make ${spec.make.join(' ')} 退出码 ${build.exitCode}`
			: `${spec.image} 不存在或小于 ${spec.minBytes} B`;
		let reason = `EBUILD: ${why}。`;
		if (mode === 'user') {
			const list = userObjectList(root);
			if (!list.hasPtrace) {
				reason += ' Makefile 的 X86S_NAME=user 对象表仍缺 $(X86S_DIR)/obj/ptrace.o（sys.o/sig.o 的 lx_ptrace 会链接失败），修法在前置修复的 Makefile 单元。';
			}
		}
		reason += ` 尾部输出：${tail(build.output, 400).text.trim().split('\n').slice(-3).join(' | ')}`;
		return finishEvidence({
			spec,
			checks,
			commands,
			artifactAbs,
			artifactStat,
			ran: false,
			reason,
			boot: { markers: [], output: tail(build.output).text, ms: build.ms, truncated: tail(build.output).truncated },
			root,
			quiet,
			keepLog,
			buildOutput: build.output,
		});
	}

	/* ---- 2. boot it and wait for the kernel's own bytes --------------- */
	const bootArgs = qemuArgsFor(spec);
	log(`${qemuPath} ${bootArgs.join(' ')}`);
	const boot = await bootQemu({
		cmd: qemuPath,
		args: bootArgs,
		cwd: root,
		deadline,
		spec,
	});
	commands.push({
		cmd: qemuPath,
		args: bootArgs,
		cwd: root,
		exitCode: boot.exitCode,
		signal: boot.signal,
		ms: boot.ms,
	});

	const found = boot.markers;
	const missing = spec.required.filter((marker) => !found.includes(marker));
	const markerOk = missing.length === 0;
	checks.push({
		name: 'marker',
		ok: markerOk,
		detail: markerOk
			? `串口里出现 ${found.join(' / ')}`
			: `串口里缺 ${missing.join(' / ')}（看到：${found.join(' / ') || '无'}）`,
	});
	checks.push({
		name: 'boot-terminated',
		ok: boot.stopReason === 'marker',
		detail: boot.stopReason === 'marker'
			? 'qemu 在标记出现后被 SIGTERM 终止（内核 hlt 停住，qemu 不会自己退出）'
			: boot.stopReason === 'timeout'
				? `qemu 到截止时间（${timeoutMs} ms）也没打印全部标记，被终止`
				: `qemu 自行退出（exit ${boot.exitCode}${boot.signal ? `, signal ${boot.signal}` : ''}）`,
	});

	let reason;
	if (!markerOk && boot.stopReason === 'timeout') {
		reason = `ETIMEOUT: ${spec.image} 在 ${timeoutMs} ms 内没在串口打出 ${missing.join(' / ')}。`;
	} else if (!markerOk) {
		reason = `EMARKER: 串口没出现 ${missing.join(' / ')}（看到：${found.join(' / ') || '无'}）。`;
	} else if (boot.stopReason !== 'marker') {
		reason = `EMARKER: 标记齐了但 qemu 没有停在标记上（stopReason=${boot.stopReason}），证据不可信。`;
	}

	return finishEvidence({
		spec,
		checks,
		commands,
		artifactAbs,
		artifactStat,
		ran: found.length > 0,
		reason,
		boot: {
			markers: found,
			output: tail(boot.output).text,
			truncated: tail(boot.output).truncated,
			bytes: tail(boot.output).bytes,
			ms: boot.ms,
			killed: boot.stopReason,
			signal: boot.signal,
			exitCode: boot.exitCode,
		},
		root,
		quiet,
		keepLog,
		buildOutput: build.output + '\n' + boot.output,
		marker: found.find((m) => spec.required.includes(m)) ?? null,
	});
}

/**
 * Assemble the evidence object (docs §3.4) and optionally persist the raw log.
 * Kept in one place so every exit path has the same shape.
 */
function finishEvidence({
	spec,
	checks,
	commands,
	artifactAbs,
	artifactStat,
	ran,
	reason,
	boot,
	root,
	quiet,
	keepLog,
	buildOutput,
	marker = null,
}) {
	const ok = ran && checks.every((check) => check.ok);
	const sha256 = artifactStat ? sha256File(artifactAbs) : null;
	const sources = kernelSourcesForMode(spec.id, root);

	let guest = null;
	if (spec.id === 'alpine') {
		guest = { artifact: spec.image, sha256, kind: 'alpine-busybox' };
	} else if (spec.id === 'user') {
		// The L1 image's ring3 payload is the hand-written blob in
		// port/x86_64/userblob.S — not Alpine. Say so instead of copying the
		// descriptor's `alpine-busybox` label onto it.
		const blob = path.join(root, 'port/x86_64/userblob.S');
		const blobStat = statOrNull(blob);
		guest = {
			artifact: 'port/x86_64/userblob.S',
			sha256: blobStat ? sha256File(blob) : null,
			kind: 'user-blob',
			note: 'L1 ring3 用例的手工机器码 blob（不是 Alpine）；Alpine 客机在 alpine 模式。',
		};
	}

	let logPath = null;
	if (keepLog) {
		try {
			const dir = path.join(root, 'build/c6os-arch');
			fs.mkdirSync(dir, { recursive: true });
			logPath = path.join('build/c6os-arch', `x64-${spec.id}.log`);
			fs.writeFileSync(path.join(root, logPath), buildOutput ?? '');
		} catch {
			logPath = null;
		}
	}

	const evidence = {
		arch: id,
		contract,
		mode: spec.id,
		ran,
		ok,
		kernel: {
			source: 'native',
			artifact: spec.image,
			sha256,
			bytes: artifactStat ? artifactStat.size : 0,
			// One run's real list (alpine 25 / sched 6 / user 0) = the mode's own
			// Makefile input list (docs §3.4).
			sources,
			sourcesScope: 'mode',
		},
		linuxAbi: {
			supported: true,
			used: spec.linuxAbiUsed,
			entry: 'int 0x80',
			guest,
			marker: spec.linuxAbiUsed ? marker : null,
		},
		boot: {
			markers: boot.markers ?? [],
			output: boot.output ?? '',
			...(boot.truncated === undefined ? {} : { truncated: boot.truncated }),
			...(boot.bytes === undefined ? {} : { outputBytes: boot.bytes }),
			ms: boot.ms ?? 0,
			...(boot.killed === undefined ? {} : { killed: boot.killed }),
			...(boot.signal === undefined ? {} : { signal: boot.signal }),
			...(boot.exitCode === undefined ? {} : { exitCode: boot.exitCode }),
		},
		checks,
		exitCode: ok ? 0 : 1,
		commands,
	};
	if (reason !== undefined && reason !== null) evidence.reason = reason;
	if (logPath) evidence.log = logPath;

	if (!quiet) {
		const verdict = ok ? 'OK' : `NOT OK${evidence.reason ? ` (${String(evidence.reason).split(':')[0]})` : ''}`;
		process.stderr.write(
			`[c6os-arch-x64] ${spec.id}: ${verdict} — ran=${ran} markers=[${(boot.markers ?? []).join(', ')}] in ${boot.ms ?? 0} ms\n`,
		);
	}
	return evidence;
}

/* ------------------------------------------------------------------ cli --- */

function usage() {
	return [
		'usage: node tools/c6os-arch/c6os-arch-x64.mjs <action> [options]',
		'',
		'  --describe               descriptor (docs §3.2) as JSON',
		'  --plan[=mode]            plan for a mode (alpine | sched | user)',
		'  --run[=mode]             really build + boot under qemu (default: alpine)',
		'  --mode=<mode>            mode for a bare --plan/--run',
		'  --timeout=<ms>           whole-run budget for --run (default 180000)',
		'  --keep-log               also write the raw log under build/c6os-arch/',
		'  --quiet                  no progress on stderr',
		'  --json                   JSON output (always on today)',
	].join('\n');
}

async function main(argv) {
	const args = argv.slice(2);
	let action = null;
	let mode = null;
	let timeoutMs;
	let keepLog = false;
	let quiet = false;

	for (const arg of args) {
		const eq = /^(--(?:plan|run|mode|timeout))=(.*)$/.exec(arg);
		if (arg === '--describe') {
			action = 'describe';
		} else if (arg === '--plan' || arg === '--run') {
			action = arg.slice(2);
		} else if (arg === '--json') {
			/* JSON is the only output format; accepted for symmetry. */
		} else if (arg === '--keep-log') {
			keepLog = true;
		} else if (arg === '--quiet') {
			quiet = true;
		} else if (eq && eq[1] === '--plan') {
			action = 'plan';
			mode = eq[2];
		} else if (eq && eq[1] === '--run') {
			action = 'run';
			mode = eq[2];
		} else if (eq && eq[1] === '--mode') {
			mode = eq[2];
		} else if (eq && eq[1] === '--timeout') {
			timeoutMs = Number(eq[2]);
		} else {
			process.stderr.write(`unknown argument: ${arg}\n${usage()}\n`);
			return 2;
		}
	}

	if (!action) {
		process.stderr.write(`${usage()}\n`);
		return 2;
	}

	if (action === 'describe') {
		process.stdout.write(`${JSON.stringify(describe(), null, 2)}\n`);
		return 0;
	}

	const chosen = mode ?? DEFAULT_MODE;
	if (action === 'plan') {
		process.stdout.write(`${JSON.stringify(plan({ mode: chosen }), null, 2)}\n`);
		return 0;
	}

	const evidence = await run({
		mode: chosen,
		...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
		keepLog,
		quiet,
	});
	process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
	return evidence.ok ? 0 : 1;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked && invoked === fileURLToPath(import.meta.url)) {
	main(process.argv).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}\n`);
			process.exitCode = 1;
		},
	);
}