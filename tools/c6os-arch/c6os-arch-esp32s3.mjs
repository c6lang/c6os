/* SPDX-License-Identifier: MIT */
/**
 * c6os-arch-esp32s3 —— ESP32-S3 端 arch 适配层（契约 v1）
 *
 * 端：ESP32-S3 真板，控制台走 USB-Serial/JTAG（/dev/ttyACM0，USB id 303a:1001）。
 * 参考：docs/porting-esp32s3.md（板子/镜像/串口/上板阶梯）、docs/c6os-arch.md §4.4。
 *
 * ## 构建 + 校验 + 烧写流程（全部来自 Makefile / 既有工具，不另造）
 *
 *   1. `make s3`                  → build/s3/c6os.bin（Makefile 的构建规则：
 *                                   c6c --emit-ctu → xtensa-gcc → ld -T port/s3/link.ld
 *                                   → esptool elf2image + tools/chkimg.py 校验）。
 *   2. `make s3-min`（可选冒烟）  → build/s3/min.bin（80 B banner 桩，只证明烧写通路，
 *                                   **不是** c6os 跑起来的证据）。
 *   3. `python3 tools/chkimg.py build/s3/c6os.elf build/s3/c6os.bin 0x0`
 *                                  —— 与 Makefile 的 `$(BUILD)/c6os.bin` 规则逐字一致
 *                                  （flash 段文件偏移 == LMA，ROM 才知道把段映射到哪）。
 *   4. 烧写：`sudo -n esptool --chip esp32s3 --port <port>
 *      --before default_reset --after hard-reset write-flash 0x0 <bin>`
 *                                  —— 下载模式由 esptool 自己造：`--before
 *                                  default_reset` 拉 DTR/RTS 让 ROM 进 bootloader，
 *                                  所以板上即使正跑着 panic 循环的镜像也能重烧，
 *                                  **不需要**人按住 BOOT 再点 RESET（那正是
 *                                  tools/flash-s3.sh 的 `--before no-reset` 假设）。
 *                                  只有直连写不能 sync 时才退回
 *                                  `tools/flash-s3.sh <bin>`（同一镜像/端口、假设
 *                                  板子已在下载模式），`commands[].via` 记下实际路径。
 *                                  幂等：绝不 erase-flash、绝不写别的偏移/别的镜像。
 *   5. 串口：`python3 tools/serial.py --port <port> --time <s>`（它已正确处理
 *      USB-JTAG 的 DTR/RTS）读回启动字节，读满 options.serialMs（默认 15000 ms）；
 *      BOOT_MARKERS 全部出现就提前收工。
 *
 * ## 启动 marker（哪张镜像打印哪几条）
 *
 *   默认 S3 镜像（port/s3/console.c + kernel/os.c6）：
 *   - `c6os s3 boot`  —— port/s3/console.c 的 banner（port_init 前半段跑到）；
 *   - `c6os: alive`   —— kernel/os.c6 的内核入口。
 *
 *   linux-abi 验收镜像（tests/t_s3_linuxabi.c6）：
 *   - `c6os s3 boot`             —— 同上，内核先起来；
 *   - `hello from s3 user`       —— 留给 M2 用户态客机经 linux-abi write 的证明，
 *                                   今天这张内核上下文验收镜像**不打**它；
 *   - `c6os s3 linux-abi: PASS`  —— 内核在系统调用返回后打的判定行（今天真正打这条）。
 *
 *   run({flash:true}) 至少要求其中一条（任一即可），看到几条记几条；
 *   boot.markers 按 BOOT_MARKERS 的顺序如实列出。一条都看不到就 `ran:false, ok:false,
 *   reason:'ENOBOOT: 串口 <N> B 无 marker（tail: …）'`（不伪造成功）。捕获到的
 *   字节永远放进 boot.output（8 KiB 截断，boot.bytes 保留原始计数）；串口里出现
 *   `Guru Meditation` / `panic'ed` 时，把那行摘要写进 reason，下一个人知道往哪看。
 *
 * ## linux-ABI 边界（必须写实，不是 bug）
 *
 *   linuxAbi.supported === true，范围 C（用户裁定）：只做 ABI 入口，不承诺完整
 *   Linux 用户态。include/c6os/caps.h 把 Linux ABI 分成两档，
 *   C6OS_CAP_LINUX_ABI_FULL = MMU|USER|IRQ_USER（x86-64 等有 MMU 的端）与
 *   C6OS_CAP_LINUX_ABI_FLAT = USER|IRQ_USER（无 MMU，单地址空间）。
 *   S3 在 `LINUX_ABI=1` 时声明 CAPS_S3=6（FLAT），Makefile 同时加
 *   -DC6OS_LINUX_ABI_FLAT=1，所以走的是 FLAT 这一档：单地址空间，没有 MMU
 *   隔离（不是安全边界）。
 *   已经证明的：port/s3/linux_abi.c 提供入口 s3_linux_syscall(nr, a1..a6) →
 *   LxRegs → lx_syscall()，tests/t_s3_linuxabi.c6 在**内核上下文**里用 x86_64
 *   的系统调用号/参数序/返回值语义调它；真板实测（make LINUX_ABI=1 S3_LEAN=1
 *   S3_MAIN=tests/t_s3_linuxabi.c6 s3 + 烧写 + 串口）打印
 *   `c6os s3 boot` / `c6os s3 linux-abi bringup` / `hello from s3 kernel ABI` /
 *   `write ret=25` / `[lx] ENOSYS nr=9999` / `unknown ret=-38` /
 *   `c6os s3 linux-abi: PASS`，没有 TRAP。
 *   还没有的：用户态客机。M1 下 PS.UM 仍是 0，port_user_enter 只做“换栈 +
 *   调函数”，没有 Xtensa `syscall` 指令的陷入帧；那是 M2（port/s3/linux_asm.S），
 *   尚未实现。另外 c6os-linux-abi 的规范号/结构是 x86_64 Linux ABI，而 S3 是
 *   Xtensa：客机必须重编译到 Xtensa。
 *   因此 `linuxAbi.used` 只在串口真的看到 linux-abi 的证据
 *   （LINUX_ABI_MARKERS）时才为 true，默认镜像恒为 false —— 不靠镜像名字猜。
 *
 * ## 描述符推导（不做静态清单拍脑袋）
 *
 *   - kernelSources：解析 Makefile 的 `S3_C6`（= `S3_MAIN` + `kernel/panic.c6` +
 *     `kernel/log.c6` + `$(filter-out $(S3_SKIP_C6),$(S3_EXTRA_C6))`），展开后取
 *     `kernel/*.c6`。S3_SKIP_C6 排掉 heap/sem/queue —— 这些文件确实不编进 S3 镜像。
 *   - portLayer：展开 Makefile 的 `S3_OBJ_CORE` / `S3_OBJ_FULL` / `S3_OBJ_WIFI`
 *     （默认 S3_LEAN=0），按 `$(BUILD)/obj/<name>.o: <源>` 规则反查源文件，取
 *     `port/s3/*` 的 .c/.S，加上 c6os.elf 规则里的 `port/s3/link.ld`，再加上这些
 *     源文件直接 `#include "…"` 到的 port/s3 头文件。条件分支（-DS3_WITH_WIFI
 *     才编 wifi_regulatory.c 等）按默认构建忽略。
 *   - 解析失败时退回文件头注释里记录的同一条明示清单（fallback），不静默给空表。
 *
 * ## CLI
 *
 *   node tools/c6os-arch/c6os-arch-esp32s3.mjs --describe|--plan[=flash]|
 *        --run[=flash]|--board [--json] [--port=/dev/ttyACM0] [--quiet]
 *
 *   describe()/plan() 只读 Makefile 与 fs 元数据，**绝不打开串口、不启动进程**；
 *   board() 只做 accessSync 探测。run() 是唯一会 make/烧写/读串口的函数。
 *   `esptool erase-flash` 永远不会被本模块调用。
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const id = 'c6os-arch-esp32s3';
export const contract = 1;
/** contract v1 的 conform() 也看模块级 kind（ARCH_KINDS[id] === 'native'）。 */
export const kind = 'native';

/** xtensa-esp32s3 交叉工具链走的是 xtensa LX7 裸机。 */
export const RUNTIME = 'xtensa-esp32s3';
export const DEFAULT_PORT = '/dev/ttyACM0';
export const ARTIFACT = 'build/s3/c6os.bin';
export const ELF_ARTIFACT = 'build/s3/c6os.elf';
export const SMOKE_ARTIFACT = 'build/s3/min.bin';
/** 真实内核镜像远大于这个下限；min.bin 只有 80 B，不能拿来冒充。 */
export const MIN_IMAGE_BYTES = 100000;
/**
 * 串口上算“S3 真的起来了”的字节，顺序固定（boot banner 在前）：
 * 默认镜像打 `c6os s3 boot` + `c6os: alive`；linux-abi 验收镜像打
 * `c6os s3 boot` + `c6os s3 linux-abi: PASS`（`hello from s3 user` 是 M2
 * 用户态客机的 marker，今天这张内核上下文镜像不打它）。任一出现即 ran，
 * 全部出现才提前收工。
 */
export const BOOT_MARKERS = ['c6os s3 boot', 'c6os: alive', 'hello from s3 user', 'c6os s3 linux-abi: PASS'];
/**
 * 串口上算“这张镜像真的走过 linux-abi”的字节，任一条即可（`hello from s3 user`
 * 是客机/验收用例经 linux-abi write 写出来的；`PASS` 是内核在系统调用返回后
 * 打的判定行）。默认镜像两条都不会打 → linuxAbi.used=false，不靠镜像名猜。
 */
export const LINUX_ABI_MARKERS = ['hello from s3 user', 'c6os s3 linux-abi: PASS'];
export const CHKIMG_ARGS = ['tools/chkimg.py', ELF_ARTIFACT, ARTIFACT, '0x0'];
/** write-flash 实测约 20 s；给 120 s 上限，超时就 SIGKILL 并把 tail 写进 reason。 */
export const FLASH_TIMEOUT_MS = 120000;
/** 读串口的默认时长（tools/serial.py 的 --time）。 */
export const SERIAL_MS_DEFAULT = 15000;
/** boot.output 的证据上限：8 KiB（头部 + 尾部，中间用一行摘要隔开）。 */
export const EVIDENCE_LIMIT = 8192;

/**
 * 直连烧写命令（sudo 之外的完整参数）。`--before default_reset` 是让 esptool
 * 自己把板子拉进下载模式的关键；`--after hard-reset` 让烧完的镜像立刻跑起来。
 * 只写 0x0 一个偏移、只写传入的那一个镜像。
 */
export function esptoolFlashArgs({ port = DEFAULT_PORT, bin = ARTIFACT } = {}) {
	return [
		'-n',
		'esptool',
		'--chip',
		'esp32s3',
		'--port',
		port,
		'--before',
		'default_reset',
		'--after',
		'hard-reset',
		'write-flash',
		'0x0',
		bin,
	];
}


/**
 * 诚实边界原文：只支持 FLAT（USER|IRQ_USER，CAPS_S3=6 + -DC6OS_LINUX_ABI_FLAT=1，
 * 单地址空间、无 MMU 隔离）+ 入口已在真板内核上下文证明（write/ENOSYS）+
 * 用户态客机（Xtensa syscall 陷入帧 + PS.UM）是 M2、尚未实现 + 规范号是 x86_64
 * （客机要重编译到 Xtensa）。测试会断言 reason 里出现 FLAT / M2 / CAPS_S3 /
 * C6OS_LINUX_ABI_FLAT / x86_64，且不再声称“端口未实现”。
 */
export const LINUX_ABI_REASON =
	'FLAT（USER|IRQ_USER，CAPS_S3=6 + 构建期 -DC6OS_LINUX_ABI_FLAT=1）：无 MMU 的单地址空间，没有地址空间隔离（不是安全边界）；' +
	'ABI 入口 s3_linux_syscall(nr,a1..a6) 已在真板上以内核上下文证明（write 返回 25、未知号 ENOSYS -38，串口 `c6os s3 linux-abi: PASS`），' +
	'但用户态客机还没实现——Xtensa `syscall` 陷入帧 + PS.UM 是 M2（今天 PS.UM 仍是 0）；' +
	'c6os-linux-abi 的号/结构沿用 x86_64 Linux ABI，客机必须重编译到 Xtensa。';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** 解析失败时的明示清单（与当前 Makefile 默认构建一致，测试只校验存在性）。 */
const KERNEL_FALLBACK = [
	'kernel/event.c6',
	'kernel/log.c6',
	'kernel/mutex.c6',
	'kernel/os.c6',
	'kernel/panic.c6',
	'kernel/task.c6',
	'kernel/tick.c6',
	'kernel/timeout.c6',
	'kernel/timer.c6',
];

const PORT_FALLBACK = [
	'port/s3/app_desc.c',
	'port/s3/button.c',
	'port/s3/console.c',
	'port/s3/core1.c',
	'port/s3/ctx.S',
	'port/s3/ctx.c',
	'port/s3/display.c',
	'port/s3/fast.c',
	'port/s3/flash.c',
	'port/s3/i2s.c',
	'port/s3/idf_cal.h',
	'port/s3/idf_shim.c',
	'port/s3/irampad.c',
	'port/s3/irq.S',
	'port/s3/irq.c',
	'port/s3/link.ld',
	'port/s3/lmac_tramp.S',
	'port/s3/marks.c',
	'port/s3/memmap.h',
	'port/s3/panel.c',
	'port/s3/phy_cal_idf.c',
	'port/s3/phy_init_data.c',
	'port/s3/reg.c',
	'port/s3/start.S',
	'port/s3/w2c.S',
	'port/s3/wifi_creds.h',
	'port/s3/wifi_glue.c',
	'port/s3/wifi_stub.c',
	'port/s3/wifi_win2.c',
	'port/s3/wifi_win2.h',
	'port/s3/win_bridge.S',
	'port/s3/win_island.c',
	'port/s3/wpa_crypto.c',
	'port/s3/wpa_supp.c',
];

function resolveRoot(root) {
	return root ? path.resolve(root) : ROOT;
}

/**
 * tools/c6os-arch/cli.mjs 的 `-- <端选项>` 把 `--flash` 解析成字符串 'true'，
 * 所以布尔开关按“真值/假值”归一化，而不是只认 === true。
 */
function isTruthyFlag(value) {
	return value === true || value === 'true' || value === '1' || value === 1;
}

function isFalsyFlag(value) {
	return value === false || value === 'false' || value === '0' || value === 0;
}

function positiveMs(value, fallback) {
	const ms = Number(value);
	return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

function words(value) {
	return String(value ?? '')
		.trim()
		.split(/\s+/)
		.filter(Boolean);
}

/** 只在括号深度 0 处按逗号切参数（值里没有逗号，但别赌）。 */
function splitArgs(text) {
	const out = [];
	let depth = 0;
	let cur = '';
	for (const ch of String(text)) {
		if (ch === '(' || ch === '{') depth += 1;
		else if (ch === ')' || ch === '}') depth -= 1;
		if (ch === ',' && depth === 0) {
			out.push(cur);
			cur = '';
			continue;
		}
		cur += ch;
	}
	out.push(cur);
	return out;
}

function expand(value, vars, depth = 0) {
	if (depth > 12 || value === undefined || value === null) return '';
	let out = String(value);
	// 逐层展开；每轮处理最内层的 $(...)，嵌套 addprefix/notdir 靠多轮收敛。
	for (let i = 0; i < 24; i += 1) {
		const next = out.replace(/\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (_whole, expr) =>
			evalRef(expr.trim(), vars, depth + 1),
		);
		if (next === out) break;
		out = next;
	}
	return out;
}

function evalRef(expr, vars, depth) {
	const fn = /^(filter-out|filter|addprefix|addsuffix|notdir|sort|strip|subst|findstring)\s+([\s\S]*)$/.exec(
		expr,
	);
	if (fn) {
		const name = fn[1];
		const args = splitArgs(fn[2]);
		switch (name) {
			case 'filter-out': {
				const patterns = words(expand(args[0] ?? '', vars, depth));
				return words(expand(args[1] ?? '', vars, depth))
					.filter((w) => !patterns.includes(w))
					.join(' ');
			}
			case 'filter': {
				const patterns = words(expand(args[0] ?? '', vars, depth));
				return words(expand(args[1] ?? '', vars, depth))
					.filter((w) => patterns.includes(w))
					.join(' ');
			}
			case 'addprefix': {
				const prefix = expand(args[0] ?? '', vars, depth);
				return words(expand(args[1] ?? '', vars, depth))
					.map((w) => prefix + w)
					.join(' ');
			}
			case 'addsuffix': {
				const suffix = expand(args[0] ?? '', vars, depth);
				return words(expand(args[1] ?? '', vars, depth))
					.map((w) => w + suffix)
					.join(' ');
			}
			case 'notdir':
				return words(expand(args[0] ?? '', vars, depth))
					.map((w) => w.slice(w.lastIndexOf('/') + 1))
					.join(' ');
			case 'sort':
				return [...new Set(words(expand(args[0] ?? '', vars, depth)))].sort().join(' ');
			case 'strip':
				return words(expand(args[0] ?? '', vars, depth)).join(' ');
			case 'subst': {
				const from = expand(args[0] ?? '', vars, depth);
				const to = expand(args[1] ?? '', vars, depth);
				return expand(args[2] ?? '', vars, depth).split(from).join(to);
			}
			case 'findstring': {
				const needle = expand(args[0] ?? '', vars, depth);
				const hay = expand(args[1] ?? '', vars, depth);
				return hay.includes(needle) ? needle : '';
			}
			default:
				return '';
		}
	}
	const subst = /^([A-Za-z_][A-Za-z0-9_]*):([^=]*)=(.*)$/.exec(expr);
	if (subst) {
		const base = expand(vars.get(subst[1]) ?? '', vars, depth + 1);
		const from = subst[2];
		const to = subst[3];
		return words(base)
			.map((w) => {
				if (from.includes('%')) {
					const [head, tail] = from.split('%');
					if (w.startsWith(head) && w.endsWith(tail)) {
						return to.replace('%', w.slice(head.length, w.length - tail.length));
					}
					return w;
				}
				return w.endsWith(from) ? w.slice(0, w.length - from.length) + to : w;
			})
			.join(' ');
	}
	if (!vars.has(expr)) return '';
	return expand(vars.get(expr), vars, depth + 1);
}

/**
 * 默认构建的条件分支（-DS3_WITH_WIFI / S3_LEAN=1 / S3_W2C_*）一律按关闭处理，
 * 所以解析时整块跳过 if / else / endif 包住的行；其余行照常读。
 */
function activeLines(text) {
	const lines = [];
	let cond = 0;
	for (const raw of String(text).split('\n')) {
		const line = raw.trim();
		if (/^(ifeq|ifneq|ifdef|ifndef)\b/.test(line)) {
			cond += 1;
			continue;
		}
		if (/^endif\b/.test(line)) {
			cond = Math.max(0, cond - 1);
			continue;
		}
		if (/^else\b/.test(line)) continue;
		if (cond > 0) continue;
		lines.push(raw);
	}
	return lines;
}

function parseVars(lines) {
	const vars = new Map();
	for (const line of lines) {
		const m = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*(::=|\?=|\+=|:=|=)[ \t]*(.*)$/.exec(line);
		if (!m) continue;
		const name = m[1];
		const op = m[2];
		const value = m[3].trim();
		if (op === '+=') vars.set(name, ((vars.get(name) ?? '') + ' ' + value).trim());
		else if (op === '?=') {
			if (!vars.has(name)) vars.set(name, value);
		} else vars.set(name, value);
	}
	return vars;
}

function makefileText(root) {
	try {
		return fs.readFileSync(path.join(root, 'Makefile'), 'utf8').replace(/\\\r?\n/g, ' ');
	} catch {
		return null;
	}
}

/** Makefile 里 `$(BUILD)/obj/<name>.o: <first-prereq> …` 的对象→源映射。 */
function objectRules(lines) {
	const rules = new Map();
	for (const line of lines) {
		const m = /^\$\(BUILD\)\/obj\/([A-Za-z0-9_]+)\.o:[ \t]*(.*)$/.exec(line);
		if (!m) continue;
		rules.set(m[1], words(m[2]));
	}
	return rules;
}

function includesOf(root, rel) {
	const found = new Set();
	let text;
	try {
		text = fs.readFileSync(path.join(root, rel), 'utf8');
	} catch {
		return found;
	}
	for (const m of text.matchAll(/^\s*#\s*include\s*"([^"]+)"/gm)) {
		const candidate = path.join(path.dirname(path.join(root, rel)), m[1]);
		const relCandidate = path.relative(root, candidate);
		if (!relCandidate.startsWith('port/s3/')) continue;
		if (fs.existsSync(candidate)) found.add(relCandidate);
	}
	return found;
}

function deriveBuildInputs(root) {
	const text = makefileText(root);
	if (!text) return { kernelSources: [...KERNEL_FALLBACK], portLayer: [...PORT_FALLBACK], derivation: 'fallback（读不到 Makefile）' };

	const lines = activeLines(text);
	const vars = parseVars(lines);

	// ---- kernelSources：展开 S3_C6（S3_MAIN + panic/log + filter-out(S3_SKIP_C6)）
	let kernelSources = [];
	const s3c6 = vars.has('S3_C6') ? expand(vars.get('S3_C6'), vars) : '';
	kernelSources = words(s3c6).filter((p) => p.startsWith('kernel/') && p.endsWith('.c6'));
	if (kernelSources.length < 3) kernelSources = [...KERNEL_FALLBACK];

	// ---- portLayer：展开 S3_OBJ_{CORE,FULL,WIFI} → 反查 port/s3 源 + link.ld + 头文件
	const objects = new Set();
	for (const name of ['S3_OBJ_CORE', 'S3_OBJ_FULL', 'S3_OBJ_WIFI']) {
		if (!vars.has(name)) continue;
		for (const word of words(expand(vars.get(name), vars))) {
			const base = path.basename(word);
			if (base.endsWith('.o')) objects.add(base.slice(0, -2));
		}
	}
	const rules = objectRules(lines);
	const sources = new Set();
	for (const obj of objects) {
		for (const prereq of rules.get(obj) ?? []) {
			if (prereq.startsWith('port/s3/') && /\.(c|S)$/.test(prereq)) sources.add(prereq);
		}
	}
	// c6os.elf 规则的链接脚本（`$(BUILD)/c6os.elf: … port/s3/link.ld`）
	let linkScripts = [];
	const elfRule = lines.find((line) => /^\$\(BUILD\)\/c6os\.elf:/.test(line));
	if (elfRule) linkScripts = words(elfRule.slice(elfRule.indexOf(':') + 1)).filter((p) => p.startsWith('port/s3/') && p.endsWith('.ld'));
	if (linkScripts.length === 0 && fs.existsSync(path.join(root, 'port/s3/link.ld'))) linkScripts = ['port/s3/link.ld'];

	const headers = new Set();
	for (const source of sources) {
		for (const prereq of rules.get(path.basename(source).replace(/\.(c|S)$/, '')) ?? []) {
			if (prereq.startsWith('port/s3/') && prereq.endsWith('.h')) headers.add(prereq);
		}
		for (const header of includesOf(root, source)) headers.add(header);
	}

	let portLayer = [...sources].sort().concat(linkScripts.sort(), [...headers].sort());
	if (sources.size < 10) {
		return {
			kernelSources,
			portLayer: [...PORT_FALLBACK],
			derivation: 'fallback（Makefile 解析出的 port 源不足 10 个）',
		};
	}
	return {
		kernelSources,
		portLayer,
		derivation: `Makefile S3_C6=${kernelSources.length} 个内核源；S3_OBJ_{CORE,FULL,WIFI} → ${sources.size} 个 port/s3 源 + ${linkScripts.length} 个链接脚本 + ${headers.size} 个头文件`,
	};
}

function findTool(name) {
	for (const dir of String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
		const candidate = path.join(dir, name);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			/* 继续找 */
		}
	}
	return null;
}

function accessOf(target, mode) {
	try {
		fs.accessSync(target, mode);
		return true;
	} catch {
		return false;
	}
}

function sha256Of(file) {
	const hash = createHash('sha256');
	hash.update(fs.readFileSync(file));
	return hash.digest('hex');
}

function evidenceKernel(resolvedRoot, kernelSources) {
	const file = path.join(resolvedRoot, ARTIFACT);
	let bytes = 0;
	let sha256 = null;
	try {
		bytes = fs.statSync(file).size;
		sha256 = sha256Of(file);
	} catch {
		/* 未构建 */
	}
	return { source: 'firmware', artifact: ARTIFACT, sha256, bytes, sources: [...kernelSources] };
}

/**
 * evidence.linuxAbi 的唯一构造点。`supported:true` 是真的（入口在），但
 * `used` 只由串口实际看到的 LINUX_ABI_MARKERS 决定：没读串口/default 镜像
 * → false。形参默认空数组，所以 baseEvidence() 天然是 used:false。
 */
export function linuxAbiEvidence(markers = []) {
	const seen = Array.isArray(markers) ? markers : [];
	return {
		supported: true,
		used: LINUX_ABI_MARKERS.some((marker) => seen.includes(marker)),
		entry: 's3_linux_syscall',
		guest: null,
		mode: 'flat',
		reason: LINUX_ABI_REASON,
	};
}

function baseEvidence(resolvedRoot, kernelSources) {
	return {
		arch: id,
		contract: 1,
		ran: false,
		ok: false,
		kernel: evidenceKernel(resolvedRoot, kernelSources),
		linuxAbi: linuxAbiEvidence(),
		// 串口证据的形状固定：即使没读串口，output/markers/bytes 也在（空值），
		// 读失败或没 marker 时也永远有 output，方便下一个人 debug。
		boot: { markers: [], output: '', ms: 0, bytes: 0, bytesExact: true, stderr: '' },
		checks: [],
		exitCode: 0,
		commands: [],
	};
}

function lastErrorLines(output) {
	const lines = String(output)
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
	const errors = lines.filter((line) => /error|Error|undefined reference|undeclared|错误/.test(line));
	return (errors.length > 0 ? errors.slice(-8) : lines.slice(-5)).join(' | ');
}

function isWifiGlueBaseline(output) {
	return /wifi_glue\.c/.test(output) && /undeclared|s_pr_prev_type|s_eb_used_snap|s3_zfmt|s3_pk|s_p0_alloc_type|s_ack_n/.test(output);
}

/** 产物的最小校验：存在 + 大小下限 + sha256；不跑进程。 */
function inspectImage(resolvedRoot) {
	const file = path.join(resolvedRoot, ARTIFACT);
	if (!fs.existsSync(file)) return { ok: false, detail: `${ARTIFACT} 不存在（先 make s3）`, bytes: 0, sha256: null };
	const bytes = fs.statSync(file).size;
	const sha256 = sha256Of(file);
	if (bytes <= MIN_IMAGE_BYTES) {
		return { ok: false, detail: `${ARTIFACT} 只有 ${bytes} B（≤ ${MIN_IMAGE_BYTES} B；min.bin 80 B 不算内核）`, bytes, sha256 };
	}
	return { ok: true, detail: `${ARTIFACT} ${bytes} B sha256=${sha256}`, bytes, sha256 };
}

function spawnCapture({ cmd, args = [], cwd, env = {}, timeoutMs = 180000, onData = null, captureLimit = 262144 }) {
	return new Promise((resolve) => {
		const started = Date.now();
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		let timer = null;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(result);
		};
		let child;
		try {
			child = spawn(cmd, args, {
				cwd,
				env: { ...process.env, ...env },
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			resolve({
				cmd,
				args,
				code: null,
				signal: null,
				stdout: '',
				stderr: String(err?.message ?? err),
				timedOut: false,
				ms: 0,
				error: err,
				child: null,
			});
			return;
		}
		timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill('SIGKILL');
			} catch {
				/* 已退出 */
			}
		}, Math.max(1000, timeoutMs));
		const absorb = (which, chunk) => {
			const text = chunk.toString('utf8');
			if (which === 'out') stdout = (stdout + text).slice(-captureLimit);
			else stderr = (stderr + text).slice(-captureLimit);
			if (onData) {
				try {
					onData(chunk, child);
				} catch {
					/* 回调不影响进程本身 */
				}
			}
		};
		child.stdout?.on('data', (chunk) => absorb('out', chunk));
		child.stderr?.on('data', (chunk) => absorb('err', chunk));
		child.on('error', (err) => {
			finish({
				cmd,
				args,
				code: null,
				signal: null,
				stdout,
				stderr: `${stderr}\n${String(err?.message ?? err)}`.trim(),
				timedOut,
				ms: Date.now() - started,
				error: err,
				child,
			});
		});
		child.on('close', (code, signal) => {
			finish({
				cmd,
				args,
				code,
				signal,
				stdout,
				stderr,
				timedOut,
				ms: Date.now() - started,
				error: null,
				child,
			});
		});
	});
}

function commandRecord(result, via) {
	const record = { cmd: result.cmd, args: result.args, exitCode: result.code ?? (result.signal ? -1 : null) };
	// `via` 只在有两条等价路径时标（烧写：直连 esptool vs tools/flash-s3.sh 回退）。
	if (via) record.via = via;
	return record;
}

/**
 * 只做 fs 元数据探测：describe()/plan() 不许打开串口，所以这里只有 accessSync。
 * 板子不在时 present=false，read/write=false，不抛异常。
 */
export function board({ port = DEFAULT_PORT } = {}) {
	const target = port;
	const present = accessOf(target, fs.constants.F_OK);
	return {
		present,
		port,
		path: path.resolve(target),
		read: present && accessOf(target, fs.constants.R_OK),
		write: present && accessOf(target, fs.constants.W_OK),
	};
}

export function describe(options = {}) {
	const root = resolveRoot(options.root);
	const { kernelSources, portLayer } = deriveBuildInputs(root);
	return {
		id,
		contract: 1,
		kind,
		runtime: RUNTIME,
		entry: 'port/s3/start.S:_start',
		portLayer,
		kernelSources,
		linuxAbi: {
			supported: true,
			entry: 's3_linux_syscall',
			guest: null,
			mode: 'flat',
			reason: LINUX_ABI_REASON,
		},
		capabilities: {
			tty: true, // port/s3/console.c：USB-Serial/JTAG 控制台（putc/getc + kprintf）
			fs: false, // Makefile 默认 C6OS_VFS=0；s3 目标不带 -DC6OS_VFS，kernel/vfs.c6 不参与
			net: false, // Makefile 默认 C6OS_NET=0；SAL/lwIP 不在默认 s3 构建里
			cache: false, // 无 MMU/无 D-cache 一致性层
			clock: true, // kernel/tick.c + kernel/timer.c + CCOMPARE0
			process: true, // kernel/task.c + port/s3/ctx.c 上下文切换
			build: true, // make s3（c6c --emit-ctu → xtensa-gcc → ld → esptool）
		},
		requires: {
			tools: ['make', 'esptool', 'python3'],
			artifacts: [ARTIFACT],
		},
		notes: [
			'真板：/dev/ttyACM0（USB id 303a:1001，v0.2，8MB PSRAM）；esptool v5.6.0，sudo -n 可用。',
			'启动 marker：`c6os s3 boot`（port/s3/console.c）/ `c6os: alive`（kernel/os.c6）；run({flash:true}) 至少一条。',
			'烧写：sudo -n esptool --chip esp32s3 --port <port> --before default_reset --after hard-reset write-flash 0x0 build/s3/c6os.bin（esptool 自己进下载模式，不需要按住 BOOT；直连不能 sync 才退回 tools/flash-s3.sh）；不擦除、不写别的偏移/镜像。',
			'串口证据：python3 tools/serial.py --port <port> --time <serialMs/1000>（默认 15000 ms）；读到的字节永远进 boot.output（8 KiB 截断），marker 决定 ran/ok。',
			'镜像校验：python3 tools/chkimg.py build/s3/c6os.elf build/s3/c6os.bin 0x0（Makefile 的 c6os.bin 规则逐字一致）。',
			'make s3-min 只产 80 B banner 桩，用于冒烟烧写通路，不能作为 c6os 跑起来的证据。',
			'linux ABI：支持 FLAT 入口（s3_linux_syscall → lx_syscall，范围 C = 只做 ABI 入口）。S3 无 MMU，只能 FLAT（USER|IRQ_USER，CAPS_S3=6 + -DC6OS_LINUX_ABI_FLAT=1），单地址空间无隔离；入口已在真板内核上下文证明（write=25 / ENOSYS=-38 / `c6os s3 linux-abi: PASS`），但用户态客机（Xtensa syscall 陷入帧 + PS.UM）是 M2、尚未实现；客机需重编译到 Xtensa（号/结构沿用 x86_64）。',
			'参考：docs/porting-esp32s3.md（板子/镜像/串口/上板阶梯）、docs/c6os-arch.md §4.4。',
		],
	};
}

export function plan(options = {}) {
	const root = resolveRoot(options.root);
	const port = options.port ?? DEFAULT_PORT;
	const flash = isTruthyFlag(options.flash);
	const build = !isFalsyFlag(options.build);
	const steps = [];
	const artifacts = [
		{ path: ARTIFACT, minBytes: MIN_IMAGE_BYTES, optional: false },
		{ path: ELF_ARTIFACT, minBytes: 1, optional: false },
	];

	if (build) {
		steps.push({ name: 'build', cmd: 'make', args: ['s3'], cwd: root, writes: [ARTIFACT, ELF_ARTIFACT] });
		steps.push({
			name: 'smoke-min',
			cmd: 'make',
			args: ['s3-min'],
			cwd: root,
			writes: [SMOKE_ARTIFACT],
			optional: true,
		});
		artifacts.push({ path: SMOKE_ARTIFACT, minBytes: 1, optional: true });
	}

	// 与 Makefile `$(BUILD)/c6os.bin` 规则里的 chkimg 调用完全一致（不是猜的）。
	// 标记 optional：Makefile 在 patch_halinit.py 之前跑这条校验；事后单独跑可能
	// 因为 patch 改了 .bin 的字节而失败，见 run() 里的 best-effort 说明。
	steps.push({ name: 'verify-image', cmd: 'python3', args: [...CHKIMG_ARGS], cwd: root, writes: [], optional: true });

	const blockers = [];
	if (flash) {
		const probe = board({ port });
		if (!probe.present) {
			blockers.push({
				code: 'ENODEV',
				reason: `ENODEV: ${port} 不存在（板子未插/未枚举；USB id 303a:1001 → /dev/ttyACM0）`,
			});
		}
		for (const tool of ['make', 'esptool', 'python3']) {
			if (!findTool(tool)) blockers.push({ code: 'ENOTOOL', reason: `ENOTOOL: PATH 里找不到 ${tool}` });
		}
		if (!build && !fs.existsSync(path.join(root, ARTIFACT))) {
			blockers.push({ code: 'ENOIMAGE', reason: `ENOIMAGE: build=false 但 ${ARTIFACT} 不存在，先 make s3` });
		}
		const serial = board({ port });
		const cmd = serial.read && serial.write ? 'python3' : 'sudo';
		const serialArgs = serial.read && serial.write ? ['tools/serial.py'] : ['-n', 'python3', 'tools/serial.py'];
		// 烧写：直连 esptool，`--before default_reset` 自己把板子拉进下载模式
		// （板上跑着 panic 循环镜像时也必须能重烧，不能依赖人按住 BOOT）。
		// fallback 只在直连不能 sync 时由 run() 启用：同一镜像、同一端口。
		steps.push({
			name: 'flash',
			cmd: 'sudo',
			args: esptoolFlashArgs({ port, bin: ARTIFACT }),
			cwd: root,
			writes: [],
			fallback: { cmd: 'tools/flash-s3.sh', args: [ARTIFACT], env: { PORT: port } },
		});
		steps.push({
			name: 'serial',
			cmd,
			args: [...serialArgs, '--port', port, '--time', String(Math.max(1, Math.round(positiveMs(options.serialMs, SERIAL_MS_DEFAULT) / 1000)))],
			cwd: root,
			writes: [],
		});
	}

	return { arch: id, steps, artifacts, blockers };
}

/**
 * 8 KiB 证据：短了原样返回；长了保头保尾（panic 一般在头部，reset 循环的
 * 最新一行在尾部），中间用一行摘要代替，绝不把 output 变成空。
 */
function truncateEvidence(text, limit = EVIDENCE_LIMIT) {
	const raw = String(text ?? '');
	if (raw.length <= limit) return raw;
	const marker = `\n…[${raw.length - limit} B truncated]…\n`;
	const half = Math.max(1, Math.floor((limit - marker.length) / 2));
	return raw.slice(0, half) + marker + raw.slice(-half);
}

/** 串口里的第一行 panic 证据（`Guru Meditation` / `panic'ed`），一行摘要。 */
function panicLineOf(text) {
	for (const line of String(text ?? '').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (/Guru Meditation|panic'?ed|panicked/i.test(trimmed)) {
			return trimmed.replace(/\s+/g, ' ').slice(0, 240);
		}
	}
	return '';
}

/** 最后 N 行非空文本，用 ` | ` 连成一行（reason 里用）。 */
function tailLines(text, count = 6) {
	return String(text ?? '')
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-count)
		.join(' | ');
}

/** `sudo -n` 能不能不提问就干活（跑一次 `sudo -n true`，10 s 上限）。 */
async function sudoUsable({ resolvedRoot, commands }) {
	if (!findTool('sudo')) return { ok: false, detail: 'PATH 里没有 sudo', result: null };
	const result = await spawnCapture({ cmd: 'sudo', args: ['-n', 'true'], cwd: resolvedRoot, timeoutMs: 10000 });
	commands.push(commandRecord(result, 'sudo-probe'));
	const ok = result.code === 0;
	return {
		ok,
		detail: ok
			? 'sudo -n 可用'
			: `sudo -n 不可用（exit=${result.code ?? result.signal}${result.timedOut ? ', timeout' : ''}）`,
		result,
	};
}

/**
 * 直连烧写：`--before default_reset` 由 esptool 自己拉 DTR/RTS 进下载模式，
 * 所以板上跑着 panic 循环的镜像也能重烧（不需要人按住 BOOT）。只写 0x0。
 */
async function flashDirect({ resolvedRoot, port, commands, log }) {
	const args = esptoolFlashArgs({ port, bin: ARTIFACT });
	log(`sudo ${args.join(' ')}（--before default_reset 自己进下载模式）…`);
	const result = await spawnCapture({ cmd: 'sudo', args, cwd: resolvedRoot, timeoutMs: FLASH_TIMEOUT_MS });
	commands.push(commandRecord(result, 'esptool'));
	const text = `${result.stdout}\n${result.stderr}`;
	return {
		via: 'esptool',
		cmd: 'sudo',
		args,
		result,
		ok: result.code === 0,
		// esptool 只有在逐块回读校验通过时才打印这一行；exit 0 但没这行就如实标注。
		hashVerified: /Hash of data verified/i.test(text),
		timedOut: result.timedOut,
		text,
		tail: lastErrorLines(text),
	};
}

/** 回退：既有脚本（它假设板子已在下载模式，5 次重试）。只有直连不能 sync 才用。 */
async function flashFallbackScript({ resolvedRoot, port, commands, log }) {
	log(`tools/flash-s3.sh ${ARTIFACT}（fallback：直连 esptool 不能 sync）…`);
	const result = await spawnCapture({
		cmd: 'tools/flash-s3.sh',
		args: [ARTIFACT],
		cwd: resolvedRoot,
		env: { PORT: port },
		timeoutMs: FLASH_TIMEOUT_MS,
	});
	commands.push(commandRecord(result, 'tools/flash-s3.sh'));
	const text = `${result.stdout}\n${result.stderr}`;
	return {
		via: 'tools/flash-s3.sh',
		cmd: 'tools/flash-s3.sh',
		args: [ARTIFACT],
		result,
		ok: result.code === 0,
		hashVerified: /Hash of data verified/i.test(text),
		timedOut: result.timedOut,
		text,
		tail: lastErrorLines(text),
	};
}

/**
 * 这个失败算“不能 sync”吗？只有这一类才值得退回 tools/flash-s3.sh：
 * 端口没枚举/被占、ROM 不回话、写超时、协议握手坏。写了一半失败、MD5 不匹配、
 * 参数错误都不是——那些再重试一遍只会浪费 120 s。
 */
function looksLikeSyncFailure(text) {
	return /Failed to connect|Failed to sync|Write timeout|No serial data|Invalid head of packet|Failed to read from serial|Could not open port|serial exception|Timed out waiting for packet/i.test(
		String(text ?? ''),
	);
}

/**
 * 烧写后读串口：复用 tools/serial.py（它已经处理了 USB-JTAG 的 termios 与
 * DTR/RTS —— DTR=1 会把 GPIO0 压成下载模式，必须松开）。
 * 读满 serialMs；BOOT_MARKERS 全部出现就立刻收工，只看到一条给 1.5 s 宽限。
 * 无论有没有 marker，捕获到的字节都返回（truncateEvidence 到 8 KiB）。
 * `capture` 是测试缝：默认 spawnCapture，测试传假 runner 喂串口文本（不开端口）。
 */
export async function collectSerial({ resolvedRoot, port, serialMs, commands = [], capture = spawnCapture }) {
	const probe = board({ port });
	const base = probe.read && probe.write
		? ['python3', 'tools/serial.py']
		: ['sudo', '-n', 'python3', 'tools/serial.py'];
	const seconds = (Math.max(1000, positiveMs(serialMs, SERIAL_MS_DEFAULT)) / 1000).toFixed(1);
	const cmd = base[0];
	const args = [...base.slice(1), '--port', port, '--time', seconds];
	const started = Date.now();
	let raw = '';
	let seen = [];
	let graceTimer = null;
	const result = await capture({
		cmd,
		args,
		cwd: resolvedRoot,
		// serial.py 打开端口前最多等 10 s 让设备重新枚举；再给收尾余量。
		timeoutMs: Math.max(1000, positiveMs(serialMs, SERIAL_MS_DEFAULT)) + 25000,
		onData: (chunk, child) => {
			raw = (raw + chunk.toString('utf8')).slice(-262144);
			// marker 一旦出现就记住：后面输出再多也不能把已经看到的证据滚掉。
			const found = new Set(seen);
			for (const marker of BOOT_MARKERS) if (raw.includes(marker)) found.add(marker);
			seen = BOOT_MARKERS.filter((marker) => found.has(marker));
			if (seen.length >= BOOT_MARKERS.length) {
				try {
					child.kill('SIGTERM');
				} catch {
					/* 已退出 */
				}
				return;
			}
			if (seen.length > 0 && !graceTimer) {
				graceTimer = setTimeout(() => {
					try {
						child.kill('SIGTERM');
					} catch {
						/* 已退出 */
					}
				}, 1500);
			}
		},
	});
	if (graceTimer) clearTimeout(graceTimer);
	commands.push(commandRecord(result, 'serial'));
	const stdout = String(result.stdout ?? '');
	const stderr = String(result.stderr ?? '').trim();
	// serial.py 自己会把原始字节原样写到 stdout，最后加一行 `[bytes=N]`；
	// 那行是工具的诊断，剥掉，但它的 N 是唯一准确的“原始字节数”。
	const trailer = /\[bytes=(\d+)\]/.exec(stdout);
	const body = stdout.replace(/\n?\[bytes=\d+\]\s*$/, '').replace(/^\n+/, '');
	const bytes = trailer ? Number(trailer[1]) : Buffer.byteLength(body, 'utf8');
	const panic = panicLineOf(body) || panicLineOf(stderr);
	const tail = tailLines(body || stderr);
	return {
		markers: seen,
		output: truncateEvidence(body || stderr),
		ms: Date.now() - started,
		bytes,
		bytesExact: Boolean(trailer),
		stderr: truncateEvidence(stderr, 1024),
		panic,
		tail,
		result,
	};
}

export async function run(options = {}) {
	const root = resolveRoot(options.root);
	const port = options.port ?? DEFAULT_PORT;
	const flash = isTruthyFlag(options.flash);
	const build = !isFalsyFlag(options.build);
	const timeoutMs = positiveMs(options.timeoutMs, 180000);
	// 读串口时长独立于整体 timeoutMs：默认 15 s，烧写/校验不受它影响。
	const serialMs = positiveMs(options.serialMs, SERIAL_MS_DEFAULT);
	const quiet = isTruthyFlag(options.quiet);
	const { kernelSources } = deriveBuildInputs(root);
	const log = (message) => {
		if (!quiet) process.stderr.write(`[esp32s3] ${message}\n`);
	};

	const evidence = baseEvidence(root, kernelSources);
	const checks = evidence.checks;
	const commands = evidence.commands;

	// ---- 1) 构建（失败就如实 EBUILD，绝不伪造镜像）--------------------------------
	if (build) {
		log('make s3 …');
		const result = await spawnCapture({ cmd: 'make', args: ['s3'], cwd: root, timeoutMs });
		commands.push(commandRecord(result));
		const ok = result.code === 0;
		checks.push({
			name: 'build',
			ok,
			detail: ok ? `make s3 成功（${result.ms} ms）` : `make s3 失败（exit=${result.code ?? result.signal}${result.timedOut ? ', timeout' : ''}）`,
		});
		if (!ok) {
			const combined = `${result.stdout}\n${result.stderr}`;
			evidence.reason =
				`EBUILD: ${lastErrorLines(combined)}` +
				(isWifiGlueBaseline(combined)
					? '（已知基线红：port/s3/wifi_glue.c 诊断变量声明在 #ifdef S3_WITH_WIFI 内、使用点在 guard 外 → undeclared；由并行 worker 修复中）'
					: '');
			evidence.exitCode = result.code ?? 1;
			return evidence;
		}
	}

	// ---- 2) 镜像存在性/大小/sha256 + 3) chkimg（与 Makefile 同一条命令）----------
	const image = inspectImage(root);
	checks.push({ name: 'image', ok: image.ok, detail: image.detail });
	if (!image.ok) {
		evidence.reason = `EIMAGE: ${image.detail}`;
		evidence.exitCode = 1;
		return evidence;
	}
	evidence.kernel.bytes = image.bytes;
	evidence.kernel.sha256 = image.sha256;
	evidence.artifacts = [{ path: ARTIFACT, bytes: image.bytes, sha256: image.sha256 }];

	log('chkimg …');
	// best-effort：Makefile 在 patch_halinit.py 之前跑同一条校验（那时若不一致
	// make 就已经红了）；这里跑在完整构建之后，patch 会改 .bin 里的少量字节，
	// 所以退出码只记录、不当作烧写门禁（镜像一致性由 make s3 自己保证）。
	const chk = await spawnCapture({ cmd: 'python3', args: [...CHKIMG_ARGS], cwd: root, timeoutMs: Math.min(timeoutMs, 60000) });
	commands.push(commandRecord(chk));
	const chkTail = `${chk.stdout}\n${chk.stderr}`.trim().split('\n').slice(-2).join(' | ');
	checks.push({
		name: 'chkimg',
		ok: chk.code === 0,
		detail: `exit=${chk.code ?? chk.signal}${chkTail ? `: ${chkTail}` : ''}`,
	});

	// ---- 4) 非显式烧写：只到“构建+校验完成”，ran:false（cli run --all 的诚实默认）
	if (!flash) {
		evidence.reason = `needs --flash: 真板烧写是显式动作（build+verify done: ${image.bytes} B, sha256 ${image.sha256}）`;
		evidence.exitCode = 0;
		return evidence;
	}

	// ---- 5) 显式烧写：直连 esptool（自己造下载模式），不能 sync 才回退脚本 ------
	const probe = board({ port });
	checks.push({
		name: 'board',
		ok: probe.present,
		detail: probe.present ? `${port} 存在（read=${probe.read} write=${probe.write}）` : `${port} 不存在`,
	});
	if (!probe.present) {
		evidence.reason = `ENODEV: ${port} 不存在（板子未插/未枚举；USB id 303a:1001 → /dev/ttyACM0）`;
		evidence.exitCode = 1;
		return evidence;
	}

	const sudo = await sudoUsable({ resolvedRoot: root, commands });
	checks.push({ name: 'sudo', ok: sudo.ok, detail: sudo.detail });
	if (!sudo.ok) {
		evidence.reason = 'EFLASH: 需要 sudo -n';
		evidence.exitCode = 1;
		return evidence;
	}

	let flashStep = await flashDirect({ resolvedRoot: root, port, commands, log });
	let directTail = flashStep.tail;
	if (!flashStep.ok && !flashStep.timedOut && looksLikeSyncFailure(flashStep.text)) {
		// 直连进不了 bootloader（端口被占/ROM 不回话）。回退脚本假设板子已在下载
		// 模式，成功的可能性更低，但它是既有的、经过板子的路径，值得再试一次。
		flashStep = await flashFallbackScript({ resolvedRoot: root, port, commands, log });
	}
	const flashOk = flashStep.ok;
	const flashDetailFail = (step) =>
		`${step.via} 失败（exit=${step.result.code ?? step.result.signal}${step.timedOut ? `, timeout ${FLASH_TIMEOUT_MS} ms 已 SIGKILL` : ''}）: ${step.tail}`;
	checks.push({
		name: 'flash',
		ok: flashOk,
		detail: flashOk
			? `${flashStep.via} ${ARTIFACT} → exit 0；Hash of data verified: ${flashStep.hashVerified ? 'yes' : 'not-seen'}（${flashStep.result.ms} ms）`
			: flashDetailFail(flashStep),
	});
	evidence.flash = {
		// 哪条路径真跑了（commands[].via 也留痕），以及 esptool 的回读校验有没有过。
		via: flashStep.via,
		cmd: flashStep.cmd,
		args: flashStep.args,
		hashVerified: flashStep.hashVerified,
		ok: flashOk,
		ms: flashStep.result.ms,
	};
	if (!flashOk) {
		const why = flashStep.via === 'esptool'
			? flashStep.tail
			: `直连 esptool 不能 sync（${directTail}）；fallback tools/flash-s3.sh 也失败（${flashStep.tail}）`;
		evidence.reason = `EFLASH: ${flashStep.timedOut ? `timeout ${FLASH_TIMEOUT_MS} ms（已 SIGKILL）; ` : ''}${why}`;
		evidence.exitCode = flashStep.result.code ?? 1;
		return evidence;
	}

	// ---- 6) 串口证据：字节永远如实返回；marker 决定 ran/ok ----------------------
	log(`读串口 ${port} 最多 ${serialMs} ms，等 ${BOOT_MARKERS.join(' / ')} …`);
	const serial = await collectSerial({ resolvedRoot: root, port, serialMs, commands });
	const serialOk = serial.markers.length > 0;
	checks.push({
		name: 'serial',
		ok: serialOk,
		detail:
			`tools/serial.py ${port} ${serialMs} ms → ${serial.bytes} B` +
			`${serial.bytesExact ? '' : '（无 [bytes=N] 尾巴，取解码长度近似）'}，` +
			`markers: ${serialOk ? serial.markers.join(' + ') : 'none'}` +
			`${serial.panic ? `，panic: ${serial.panic}` : ''}`,
	});
	// 与上面等价、但只谈 marker：保留既有 check 名字，读的人不用改习惯。
	checks.push({
		name: 'marker',
		ok: serialOk,
		detail: serialOk
			? `看到 ${serial.markers.join(' + ')}（${serial.ms} ms）`
			: `未看到 ${BOOT_MARKERS.join(' / ')}（${serial.ms} ms，${serial.bytes} B）`,
	});
	evidence.boot = {
		markers: serial.markers,
		output: serial.output,
		ms: serial.ms,
		bytes: serial.bytes,
		bytesExact: serial.bytesExact,
		stderr: serial.stderr,
	};
	// linuxAbi.used 只认串口实际看到的证据（LINUX_ABI_MARKERS）；默认镜像的
	// `c6os s3 boot` / `c6os: alive` 不算用过 linux-abi，keep false。
	evidence.linuxAbi = linuxAbiEvidence(serial.markers);
	evidence.ran = serialOk;
	evidence.ok = serialOk;
	evidence.exitCode = serialOk ? 0 : 1;
	if (!serialOk) {
		// 模板固定：ENOBOOT: 串口 <N> B 无 marker（tail: …）。panic 摘要插在 tail 前，
		// 那是下一个人要找的东西（Guru Meditation / StoreProhibited / PC / EXCVADDR）。
		let reason = `ENOBOOT: 串口 ${serial.bytes} B 无 marker`;
		if (serial.panic) reason += `（panic: ${serial.panic}）`;
		if (serial.tail) reason += `（tail: ${serial.tail}）`;
		if (serial.bytes === 0 && !serial.tail) reason += '（serial.py 未读到任何字节，也无 stderr）';
		evidence.reason = reason;
	}
	return evidence;
}

async function main() {
	const argv = process.argv.slice(2);
	const has = (name) => argv.some((arg) => arg === name || arg.startsWith(`${name}=`));
	const portArg = argv.find((arg) => arg.startsWith('--port='));
	const port = portArg ? portArg.slice('--port='.length) : DEFAULT_PORT;
	const serialArg = argv.find((arg) => arg.startsWith('--serial-ms='));
	const serialMs = serialArg ? positiveMs(serialArg.slice('--serial-ms='.length), SERIAL_MS_DEFAULT) : SERIAL_MS_DEFAULT;
	const flash = argv.includes('--flash');

	let out;
	if (has('--run')) {
		out = await run({ flash: has('--run=flash') || flash, port, serialMs, quiet: argv.includes('--quiet') });
	} else if (has('--plan')) {
		out = plan({ flash: has('--plan=flash') || flash, port, serialMs });
	} else if (has('--board')) {
		out = board({ port });
	} else {
		out = describe({});
	}

	process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
	if (has('--run') && out && out.ok !== true) process.exitCode = 1;
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
	main().catch((err) => {
		process.stderr.write(`c6os-arch-esp32s3: ${err?.stack ?? err}\n`);
		process.exitCode = 1;
	});
}