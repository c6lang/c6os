#!/usr/bin/env node
/*
 * coverage-matrix.mjs — wasm-linux ABI 的号级覆盖矩阵。
 *
 * 它回答三个问题，全部来自实测而不是静态猜测：
 *
 *   1. 清单（静态）：x86-64 号表里每个号落在哪个桶 ——
 *        handled  : 有效入口有分支，列出代码路径。分层后分支分布在三处：
 *                   语义分派 linux_abi_dispatch()（abi/linux/linux_abi.c6）、
 *                   架构扩展 linux_abi_arch_extra()（abi/wasm-linux/impl.c6，
 *                   含 lx_forward_nr 白名单转发到 wasm_syscall() 的号）、
 *                   薄适配器 linux_syscall() 的 exit/exit_group
 *                   （abi/wasm-linux/wasm_linux_abi.c6）；
 *        rejected : impl.c6 的 lx_reject_nr() 明确 -ENOSYS（引用源码注释作理由）；
 *        unknown  : 一路走到架构扩展末尾的 `return -WASM_ENOSYS`。
 *   2. 行为（动态）：直接调 c6os.wasm 的 `linux_syscall` 导出，对每个号打
 *      五组探针 —— 合法参数 / NULL 指针 / 窗口外指针 / 高 32 位指针 / 坏 fd
 *      —— 记录真实返回值。于是"这个号今天有没有成功路径断言"、"它有没有
 *      EFAULT/EBADF 错误路径"是量出来的，而不是从代码里读出来的。
 *   3. 缺口（派生）：零命中号、只有成功路径的号、从不返回文档 errno 的号。
 *
 * 为什么不用 gcov/kcov：c6c 没有 --coverage/gcov/插桩开关（见
 * docs/wasm-linux-abi-coverage-design.md §3.1），所以本脚本只做**号级**
 * 覆盖（syscall-number coverage）。行/分支覆盖需要往 .c6 里注入命中位图，
 * 那是设计文档 §3.2 的方案，不在这里实现。
 *
 * 用法（CLI 部分，仅在作为入口脚本运行时执行）：
 *   node tools/wasm-linux-abi/coverage-matrix.mjs              # 人类可读
 *   node tools/wasm-linux-abi/coverage-matrix.mjs --json       # 机器可读
 *   node tools/wasm-linux-abi/coverage-matrix.mjs --strict     # 有缺口就退出 1
 *   node tools/wasm-linux-abi/coverage-matrix.mjs --no-net     # 无 relay 降级
 *   node tools/wasm-linux-abi/coverage-matrix.mjs --cov        # 插桩内核命中
 *   node tools/wasm-linux-abi/coverage-matrix.mjs --page --dist web/x64-alpine
 *   WASM_LINUX_ABI_C6OS=/path/c6os.wasm node tools/...         # 换内核
 *
 * 退出码：0 = 跑完（--strict 下无缺口），1 = --strict 且有缺口，2 = 用法/环境错。
 *
 * **同时是库**（P0 gate 共用同一套探针，绝不 fork 探针表）：
 *   - `runMatrix({ c6os, net, cov })`   → 内核号矩阵（620 探针）+ 桶/判定/缺口
 *   - `runPageCorpus({ dist, corpus })` → 页面链路 50 条命令打到的号
 *   - `buildInventory()` / `loadX86Table()` / `PAGE_CORPUS` / `E` / `specFor()`
 *     / `probe modes` 等机器供 `check-linux-syscall-errors.mjs` 与
 *     `check-page-syscalls.mjs` 直接 import。gate 里因此只有"断言"和
 *     "允许清单/基线"，没有第二份探针定义。
 *
 * 宿主 import 面：本脚本从 wasm 的 import 段**解析真实函数签名**，未显式实现
 * 的导入按签名生成"返回 0"的桩，所以内核以后新增导入也不会让这个矩阵脚本
 * 链接失败（报告里会列出被桩掉的导入，提示新号可能失去意义）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根（gate 用它拼默认产物路径）。 */
export const REPO = path.resolve(HERE, '../..');

/* 分层后的三个源文件（见 docs/linux-abi-layering.md）：
 *   ADAPTER_C6   linux_syscall() 薄适配器：nr 高位 -EINVAL、exit 记账、分派路由；
 *   IMPL_C6      c6os wasm 实现：lx_reject_nr / lx_forward_nr /
 *                linux_abi_arch_extra 与全部 linux_abi_* 类型化实现；
 *   SEMANTIC_C6  语义接口：linux_abi_dispatch() 的号->语义操作分派表。 */
const ADAPTER_C6 = path.join(REPO, 'abi/wasm-linux/wasm_linux_abi.c6');
const IMPL_C6 = path.join(REPO, 'abi/wasm-linux/impl.c6');
const SEMANTIC_C6 = path.join(REPO, 'abi/linux/linux_abi.c6');
const SYSCALL_C6 = path.join(REPO, 'abi/wasm-linux/wasm_syscall.c6');
const ABI_HEADER = path.join(REPO, 'abi/wasm-linux/wasm_abi.h');
const NR_TABLE = path.join(REPO, 'tools/wasm-abi/coverage.mjs');

/* 默认内核：CLI 与 gate 一样先看环境变量，再看构建产物。页面链路那份
 * 已提交的内核（web/x64-alpine/c6os/build/wasm-load/c6os.wasm）在 CI 里
 * 才有；选它的是 gate（见 check-linux-syscall-errors.mjs 的 resolveKernel）。*/
export const DEFAULT_C6OS = path.join(REPO, 'build/wasm-core/c6os.wasm');

/* 内核线性内存的两个事实（abi/wasm-linux/wasm_abi.h）：窗口
 * [0x180000, 0x200000) 是唯一允许的指针区间，arena 在它外面。 */
export const GUEST_BASE = 0x180000;
export const MEM_LIMIT = 0x200000;

export const E = Object.freeze({
	EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, EIO: 5, EBADF: 9, EAGAIN: 11,
	ENOMEM: 12, EACCES: 13, EFAULT: 14, EBUSY: 16, EEXIST: 17, ENODEV: 19,
	ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENFILE: 23, EMFILE: 24, ENOTTY: 25,
	EFBIG: 27, ENOSPC: 28, ESPIPE: 29, EROFS: 30, EPIPE: 32, ERANGE: 34,
	ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40, ENOPROTOOPT: 92,
});
const ERRNO_NAME = new Map(Object.entries(E).map(([k, v]) => [v, k]));
export function errnoName(ret) {
	if (ret >= 0) return 'ok';
	return ERRNO_NAME.get(-ret) || `E${-ret}`;
}

/* ---------------------------------------------------------------------------
 * 1. x86-64 号表
 *
 * 不复制一份号表：从 tools/wasm-abi/coverage.mjs 的 X86_64_RAW 里读，保证
 * 本矩阵与既有的 docs/wasm-linux-abi-coverage.md 生成器用同一份事实。那个
 * 文件是脚本，直接 import 会写文档，所以这里只做文本抽取。
 * ------------------------------------------------------------------------ */
export function loadX86Table() {
	const src = fs.readFileSync(NR_TABLE, 'utf8');
	const m = /const X86_64_RAW = `([\s\S]*?)`;/.exec(src);
	if (!m) throw new Error('X86_64_RAW not found in ' + NR_TABLE);
	const byNr = new Map();
	for (const pair of m[1].trim().split(/\s+/).filter(Boolean)) {
		const sep = pair.lastIndexOf(':');
		const name = pair.slice(0, sep);
		const nr = Number(pair.slice(sep + 1));
		/* 同一个号只留第一行（与 coverage.mjs 的 X86_64_BY_NR 一致）。 */
		if (!byNr.has(nr)) byNr.set(nr, name);
	}
	return byNr;
}

/* ---------------------------------------------------------------------------
 * 2. 从 .c6 源码解析三个桶
 * ------------------------------------------------------------------------ */
function braceBody(src, from) {
	const start = src.indexOf('{', from);
	if (start < 0) throw new Error('no body at ' + from);
	let depth = 0;
	for (let i = start; i < src.length; i += 1) {
		const c = src[i];
		if (c === '{') depth += 1;
		else if (c === '}') {
			depth -= 1;
			if (depth === 0) return { body: src.slice(start, i + 1), start, end: i + 1 };
		}
	}
	throw new Error('unbalanced braces at ' + start);
}

function functionBody(src, header) {
	const at = src.indexOf(header);
	if (at < 0) throw new Error('not found: ' + header);
	return braceBody(src, at).body;
}

function numbersIn(text) {
	return [...text.matchAll(/==\s*(\d+)u/g)].map((m) => Number(m[1]));
}

/** 一行里最后一个块注释的正文（用作"为什么拒绝"的引文）。 */
function trailingComment(line) {
	const m = /\/\*([\s\S]*?)\*\//.exec(line);
	return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

/* lx_reject_nr()：每组 `if (nr == Nu || …) {` 是一个拒绝块，理由取该行
 * 尾部注释，没有就取紧邻其上的最近一段注释。 */
function parseReject(src) {
	const body = functionBody(src, 'static int lx_reject_nr(u32 nr)');
	const out = new Map();
	for (const m of body.matchAll(/if \(((?:nr == \d+u[^)]*?))\)\s*\{/g)) {
		const nums = numbersIn(m[1]);
		if (nums.length === 0) continue;
		const lineEnd = body.indexOf('\n', m.index);
		let why = trailingComment(body.slice(m.index, lineEnd));
		if (why === '') {
			const before = body.slice(Math.max(0, m.index - 1200), m.index);
			const all = [...before.matchAll(/\/\*([\s\S]*?)\*\//g)];
			if (all.length > 0) why = all[all.length - 1][1].replace(/\s+/g, ' ').trim();
		}
		for (const nr of nums) out.set(nr, why);
	}
	return out;
}

function parseForward(src) {
	const body = functionBody(src, 'static int lx_forward_nr(u32 nr)');
	const out = new Map();
	for (const m of body.matchAll(/if \(nr == (\d+)u\) \{\s*\/\*([\s\S]*?)\*\//g)) {
		out.set(Number(m[1]), m[2].replace(/\s+/g, ' ').trim());
	}
	return out;
}

/* 分派分支解析（通用）：按花括号配平取分支体，再从体里取第一条真正
 * 的调用（c6_wasm_* / lx_* / linux_abi_* / wasm_*）或 `return …;`。绝不
 * 越界到下一个分支 —— 早期版本用固定窗口扫描，把 exit(60) 的路径误写
 * 成 lx_rt_sigaction()。
 *
 * 分层后分支分布在三处（coverage 清单按有效运行路径拼装，见
 * buildInventory）：
 *   - 语义：abi/linux/linux_abi.c6 的 linux_abi_dispatch()
 *     （条件变量 nr，号带 ull 后缀）；
 *   - 架构扩展：abi/wasm-linux/impl.c6 的 linux_abi_arch_extra()
 *     （条件变量 sysnr）；
 *   - 适配器：abi/wasm-linux/wasm_linux_abi.c6 的 linux_syscall()
 *     （只剩 exit/exit_group 两号）。
 * 注：语义分派的函数头在源码里先以无函数体的原型出现，functionBody 取
 * 其后的第一个 `{`，正是定义体的花括号（原型没有花括号）。 */
function parseDispatch(src, header, condVar) {
	const body = functionBody(src, header);
	const out = new Map();
	const branchRe = new RegExp(`if \\((${condVar} == \\d+u[^)]*?)\\)\\s*\\{`, 'g');
	for (const m of body.matchAll(branchRe)) {
		const nums = numbersIn(m[1]);
		if (nums.length === 0) continue;
		const lineEnd = body.indexOf('\n', m.index);
		let note = trailingComment(body.slice(m.index, lineEnd));
		const inner = braceBody(body, m.index + m[1].length).body;
		const code = inner.slice(1, -1);
		if (note === '') {
			const c = /^\s*\/\*([\s\S]*?)\*\//.exec(code);
			if (c) note = c[1].replace(/\s+/g, ' ').trim();
		}
		/* 分支体里第一个"有意义"的调用：c6_wasm_*（宿主导入）优先，其次
		 * lx_*（impl 的处理函数）与 linux_abi_*（语义操作）同级，再次
		 * wasm_syscall（legacy 转发），最后才是 wasm_guest_ptr/
		 * wasm_fd_mark_file 这类校验辅助 —— 只报校验函数无法说明
		 * "这个号最终落到哪"。 */
		const calls = [...code.matchAll(/\b(c6_wasm_[a-z0-9_]+|lx_[a-z0-9_]+|linux_abi_[a-z0-9_]+|wasm_[a-z0-9_]+)\s*\(/g)]
			.map((x) => x[1]);
		const rank = (n) => (n.startsWith('c6_wasm_') ? 0
			: (n.startsWith('lx_') || n.startsWith('linux_abi_')) ? 1
			: n === 'wasm_syscall' ? 2 : 3);
		calls.sort((a, b) => rank(a) - rank(b));
		const call = calls.length ? [null, calls[0]] : null;
		const ret = /\breturn\s+([^;]+);/.exec(code.replace(/\/\*[\s\S]*?\*\//g, ''));
		const pathText = call
			? call[1] + '()'
			: ret
				? 'return ' + ret[1].replace(/\s+/g, ' ').trim()
				: 'inline';
		for (const nr of nums) out.set(nr, { path: pathText, note });
	}
	return out;
}

/* 转发分支落进 wasm_syscall.c6：把号映射回 legacy 分支行，作为"代码路径"
 * 的第二段。legacy 分发用 WASM_LX_SYS_* 宏，所以按宏名反查 wasm_abi.h。 */
function legacyPath(nr, legacySrc) {
	const header = fs.readFileSync(ABI_HEADER, 'utf8');
	const macros = new Map();
	for (const m of header.matchAll(/#define\s+(WASM_LX_SYS_[A-Za-z0-9_]+)\s+(LX_SYS_[A-Za-z0-9_]+|\d+)u?/g)) {
		const raw = m[2];
		if (/^\d+$/.test(raw)) macros.set(m[1], Number(raw));
		else {
			const found = new RegExp(`#define\\s+${raw}\\s+(\\d+)`).exec(header);
			if (found) macros.set(m[1], Number(found[1]));
		}
	}
	const names = [...macros.entries()].filter(([, v]) => v === nr).map(([k]) => k);
	const lines = legacySrc.split('\n');
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (!/if \(nr ==/.test(line)) continue;
		const hit =
			names.some((n) => line.includes(n)) ||
			numbersIn(line).includes(nr) ||
			new RegExp(`nr == ${nr}\\b`).test(line);
		if (hit) return { line: i + 1, text: line.trim() };
	}
	return null;
}

export function buildInventory() {
	const adapterSrc = fs.readFileSync(ADAPTER_C6, 'utf8');
	const implSrc = fs.readFileSync(IMPL_C6, 'utf8');
	const semanticSrc = fs.readFileSync(SEMANTIC_C6, 'utf8');
	const legacySrc = fs.readFileSync(SYSCALL_C6, 'utf8');
	const x86 = loadX86Table();

	/* 适配器的两条全号行为不进任何号桶（它们在分派之前对所有号生效）：
	 *   - nr 高 32 位非 0 -> -EINVAL（lx_adapter_nr_ok）；
	 *   - exit/exit_group 只记账并返回 0（下面 adapterDispatch 的两条分支）。
	 * 前者缺失说明适配器退化了，清单直接失败而不是静默少一个桶的语义。 */
	if (!adapterSrc.includes('lx_adapter_nr_ok') ||
		!adapterSrc.includes('-WASM_EINVAL')) {
		throw new Error('adapter nr high-bits -EINVAL guard not found in ' + ADAPTER_C6);
	}

	const reject = parseReject(implSrc);
	const forward = parseForward(implSrc);
	const archDispatch = parseDispatch(
		implSrc,
		'i64 linux_abi_arch_extra(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4,',
		'sysnr'
	);
	const semanticDispatch = parseDispatch(
		semanticSrc,
		'LinuxAbiRet linux_abi_dispatch(u64 nr, i64 a0, i64 a1, i64 a2, i64 a3,',
		'nr'
	);
	const adapterDispatch = parseDispatch(
		adapterSrc,
		'i64 linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5)',
		'sysnr'
	);

	/* 有效运行路径的优先级与适配器一致：适配器先截 exit/exit_group，
	 * 其次语义分派，最后才落到架构扩展。因此 archDispatch 里残留的
	 * 60/231（已被适配器截走）与 79（已被 linux_abi_getcwd 截走）两条
	 * 不可达分支被后两层覆盖；forward 白名单里与语义号重叠的 17 个号
	 * 也由语义分派在清单里占先（实际实现仍委托 wasm_syscall()），
	 * 只剩 pread64(17) 纯粹走 forward 尾巴。合并结果与分层前单文件
	 * 的 ((dispatch ∪ forward) \ reject) 号集逐一相同 —— handled
	 * 计数不变，少一个号就是分类错，不是期望变了。 */
	const dispatch = new Map([
		...archDispatch,
		...semanticDispatch,
		...adapterDispatch,
	]);

	const rows = [];
	for (const [nr, name] of [...x86.entries()].sort((a, b) => a[0] - b[0])) {
		let bucket = 'unknown';
		let code = '-';
		let why = '';
		if (reject.has(nr)) {
			bucket = 'rejected';
			code = 'lx_reject_nr()';
			why = reject.get(nr);
		} else if (dispatch.has(nr)) {
			bucket = 'handled';
			code = dispatch.get(nr).path;
			why = dispatch.get(nr).note;
		} else if (forward.has(nr)) {
			bucket = 'handled';
			const lg = legacyPath(nr, legacySrc);
			code = 'wasm_syscall()' + (lg ? ` @${lg.line}` : '');
			why = forward.get(nr);
		}
		rows.push({ nr, name, bucket, code, why });
	}

	const known = new Set(rows.map((r) => r.nr));
	const unmapped = [];
	for (const nr of [...dispatch.keys(), ...reject.keys(), ...forward.keys()]) {
		if (!known.has(nr)) {
			unmapped.push({
				nr,
				reason: dispatch.get(nr)?.path || (reject.has(nr) ? 'lx_reject_nr()' : 'wasm_syscall()'),
			});
		}
	}
	unmapped.sort((a, b) => a.nr - b.nr);
	return { rows, unmapped, reject, forward, dispatch };
}

/* ---------------------------------------------------------------------------
 * 3. wasm import 签名解析 + 宿主
 *
 * 不硬编码 47 个导入的签名：直接读二进制 type/import 段。这样内核加一个
 * 导入，本脚本仍然能链接（新导入按签名给一个返回 0 的桩，并在报告里计数）。
 * ------------------------------------------------------------------------ */
export function parseImportTypes(bytes) {
	let p = 8; // magic + version
	function uleb() {
		let result = 0;
		let shift = 0;
		for (;;) {
			const b = bytes[p++];
			result |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) break;
			shift += 7;
		}
		return result;
	}
	function skipName() {
		const n = uleb();
		const s = Buffer.from(bytes.subarray(p, p + n)).toString('utf8');
		p += n;
		return s;
	}
	const types = [];
	const imports = [];
	while (p < bytes.length) {
		const id = bytes[p++];
		const size = uleb();
		const end = p + size;
		if (id === 1) {
			const count = uleb();
			for (let i = 0; i < count; i += 1) {
				const form = bytes[p++];
				if (form !== 0x60) throw new Error('bad functype form ' + form);
				const np = uleb();
				const params = [];
				for (let k = 0; k < np; k += 1) params.push(bytes[p++]);
				const nr = uleb();
				const results = [];
				for (let k = 0; k < nr; k += 1) results.push(bytes[p++]);
				types.push({ params, results });
			}
		} else if (id === 2) {
			const count = uleb();
			for (let i = 0; i < count; i += 1) {
				const module = skipName();
				const name = skipName();
				const kind = bytes[p++];
				if (kind !== 0) {
					throw new Error(`unexpected non-function import ${module}.${name}`);
				}
				imports.push({ module, name, type: types[uleb()] });
			}
		}
		p = end;
	}
	return { types, imports };
}

/* 探针用的确定值：全部落在 [GUEST_BASE, MEM_LIMIT) 内，且每个区域都被
 * 完整清零过一次（早期版本只清 4 字节，导致 timespec 的高位是脏数据 →
 * nanosleep 假 EINVAL）。 */
export const P = {
	str: GUEST_BASE + 0x40, // "/etc/passwd\0"
	str2: GUEST_BASE + 0x80, // "/tmp/c6os-link\0"
	absent: GUEST_BASE + 0xc0, // "/tmp/c6os-missing\0"
	buf: GUEST_BASE + 0x1000, // 512 B 零缓冲（iovec 表也放这里）
	buf2: GUEST_BASE + 0x1400, // 512 B 第二个缓冲
	stat: GUEST_BASE + 0x1800, // 144/256 B 结构体
	intbuf: GUEST_BASE + 0x1c00, // 64 B
	addrlen: GUEST_BASE + 0x1c20, // u32 socklen_t = 16（recvfrom 用）
};
const REGION = [
	[P.buf, 512],
	[P.buf2, 512],
	[P.stat, 512], // statx 用 256，留足余量
	[P.intbuf, 64],
];
export const POINTER_TOKENS = new Set(['str', 'str2', 'absent', 'buf', 'buf2', 'stat', 'intbuf', 'addrlen']);
export const FD_TOKENS = new Set(['fd0', 'fd1', 'fd9', 'fd10']);

/* 每个号的参数规格：数组 = a0..a5 的 token。未列出的 handled 号一律全零，
 * 报告里标成 generic，提示"它的成功路径还没被本脚本说清"。 */
const SPEC = new Map([
	[0, ['fd0', 'buf', 'len']], // read
	[1, ['fd1', 'buf', 'len']], // write
	[2, ['str', 'zero', 'mode']], // open
	[3, ['fd9']], // close
	[4, ['str', 'stat']], // stat
	[5, ['fd9', 'stat']], // fstat
	[7, ['buf', 'zero', 'zero']], // poll(nfds=0)
	[8, ['fd9', 'zero', 'one']], // lseek
	[13, ['one', 'buf', 'buf2', 'eight']], // rt_sigaction
	[14, ['zero', 'buf2', 'buf', 'eight']], // rt_sigprocmask
	[16, ['fd1', 'tiocgwinsz', 'buf']], // ioctl
	[17, ['fd9', 'buf', 'len', 'zero']], // pread64
	[21, ['str', 'zero']], // access
	[22, ['buf']], // pipe
	[28, ['buf', 'len', 'one']], // madvise
	[32, ['fd9']], // dup
	[33, ['fd9', 'one']], // dup2
	[35, ['buf', 'buf2']], // nanosleep
	[41, ['two', 'one', 'zero']], // socket(AF_INET,SOCK_STREAM)
	[42, ['fd10', 'buf', 'len']], // connect
	[44, ['fd10', 'buf', 'len', 'zero', 'buf2', 'len']], // sendto
	[45, ['fd10', 'buf', 'len', 'zero', 'buf2', 'addrlen']], // recvfrom
	[54, ['fd10', 'six', 'one', 'buf', 'four']], // setsockopt(TCP_NODELAY)
	[55, ['fd10', 'six', 'one', 'buf', 'intbuf']], // getsockopt(TCP_NODELAY)
	[60, ['one']], // exit
	[62, ['selfpid', 'one']], // kill
	[63, ['buf']], // uname
	[72, ['fd1', 'fgetfl']], // fcntl(F_GETFL)
	[79, ['buf', 'len']], // getcwd
	[80, ['str']], // chdir
	[81, ['fd9']], // fchdir
	[82, ['str', 'str2']], // rename
	[83, ['str', 'mode']], // mkdir
	[87, ['str']], // unlink
	[88, ['str', 'str2']], // symlink
	[90, ['str', 'mode']], // chmod
	[91, ['fd9', 'mode']], // fchmod
	[95, ['mode']], // umask
	[96, ['buf', 'buf2']], // gettimeofday
	[102, []], // getuid
	[104, []], // getgid
	[107, []], // geteuid
	[108, []], // getegid
	[110, []], // getppid
	[111, []], // getpgrp
	[115, ['zero', 'zero']], // getgroups(0,NULL)
	[118, ['intbuf', 'intbuf', 'intbuf']], // getresuid
	[120, ['intbuf', 'intbuf', 'intbuf']], // getresgid
	[137, ['str', 'buf']], // statfs
	[138, ['fd9', 'buf']], // fstatfs
	[157, ['nnp', 'one']], // prctl(PR_SET_NO_NEW_PRIVS, 1)
	[160, ['zero', 'buf']], // setrlimit
	[39, []], // getpid
	[186, []], // gettid
	[200, ['selfpid', 'one']], // tkill
	[204, ['zero', 'eight', 'buf']], // sched_getaffinity(pid=0=self, size=8)
	[217, ['fd9', 'buf', 'count']], // getdents64
	[218, ['intbuf']], // set_tid_address
	[228, ['one', 'buf']], // clock_gettime
	[230, ['one', 'zero', 'buf', 'buf2']], // clock_nanosleep
	[231, ['zero']], // exit_group
	[234, ['selfpid', 'selfpid', 'one']], // tgkill
	[257, ['at', 'str', 'zero', 'mode']], // openat
	[262, ['at', 'str', 'stat', 'zero']], // newfstatat
	[263, ['at', 'str', 'zero']], // unlinkat
	[264, ['at', 'str', 'at', 'str2']], // renameat
	[266, ['str', 'at', 'str2']], // symlinkat
	[267, ['at', 'str2', 'buf', 'len']], // readlinkat
	[268, ['at', 'str', 'mode']], // fchmodat
	[273, ['intbuf', 'robsize']], // set_robust_list(len=24)
	[292, ['fd9', 'one']], // dup3
	[293, ['buf', 'zero']], // pipe2
	[302, ['zero', 'zero', 'buf', 'buf']], // prlimit64
	[316, ['at', 'str', 'at', 'str2', 'zero']], // renameat2
	[318, ['buf', 'len']], // getrandom
	[332, ['at', 'str', 'zero', 'one', 'stat']], // statx
	[334, ['buf', 'rseqsize', 'zero', 'rseqsig']], // rseq
	[439, ['at', 'str', 'zero', 'zero']], // faccessat2
]);

/** 探针参数 token（含 generic 标记），gate 也用它判断"这个号有没有指针/fd"。 */
export function specFor(nr) {
	const raw = SPEC.get(nr);
	if (!raw) return { tokens: new Array(6).fill('zero'), generic: true };
	/* linux_syscall 是 i64×7：不足 6 个参数的号补 zero，否则 JS 会把
	 * undefined 传给 i64 形参（BigInt(undefined) 直接抛）。 */
	const tokens = raw.slice(0, 6);
	while (tokens.length < 6) tokens.push('zero');
	return { tokens, generic: false };
}

/* ---------------------------------------------------------------------------
 * 4. 宿主导入（真实的假 VFS + 管道/套接字桩）
 * ------------------------------------------------------------------------ */
export function makeHost(getMem, opts) {
	const st = { writes: 0, opens: 0, stubbed: new Set(), selfPid: 0 };
	const mem = () => new Uint8Array(getMem().buffer);
	const dv = () => new DataView(getMem().buffer);
	function rangeOk(ptr, len) {
		const m = mem();
		return ptr <= m.length && len <= m.length - ptr;
	}
	function name(ptr, len) {
		return Buffer.from(mem().subarray(ptr >>> 0, (ptr >>> 0) + (len >>> 0))).toString('latin1');
	}
	function fillStat(ptr, mode, size) {
		const p = ptr >>> 0;
		mem().fill(0, p, p + 144);
		const d = dv();
		d.setBigUint64(p, 1n, true);
		d.setBigUint64(p + 8, 42n, true);
		d.setBigUint64(p + 16, 1n, true);
		d.setUint32(p + 24, mode >>> 0, true);
		d.setBigInt64(p + 48, BigInt(size), true);
		d.setBigInt64(p + 56, 4096n, true);
		d.setBigInt64(p + 64, 8n, true);
	}

	/* 假 VFS：固定 fd 9。缺路径回 ENOENT，其余成功 —— 成功路径和 ENOENT
	 * 路径都可断言；fd 不是 9 一律 EBADF。 */
	const impl = {
		memset: (p, c, n) => {
			if (rangeOk(p >>> 0, n >>> 0)) mem().fill(c & 0xff, p >>> 0, (p >>> 0) + (n >>> 0));
			return p;
		},
		memcpy: (d, s, n) => {
			if (rangeOk(d >>> 0, n >>> 0) && rangeOk(s >>> 0, n >>> 0)) {
				mem().copyWithin(d >>> 0, s >>> 0, (s >>> 0) + (n >>> 0));
			}
			return d;
		},
		memmove: (d, s, n) => impl.memcpy(d, s, n),

		c6_wasm_exit: () => {},
		c6_wasm_now: () => 1700000000n * 1000000000n,
		c6_wasm_write: (ptr, len) => {
			if (!rangeOk(ptr >>> 0, len >>> 0)) return -E.EFAULT;
			st.writes += 1;
			return len >>> 0;
		},
		/* 假 stdin：3 字节后 EOF。真实的页面宿主是 SAB/PTY，但"有没有
		 * 成功路径"与宿主实现无关，所以这里给一个确定的可读源。 */
		c6_wasm_read: (buf, len, flags) => {
			const p = buf >>> 0;
			const n = len >>> 0;
			if (!rangeOk(p, n)) return -E.EFAULT;
			return Math.min(n, 3);
		},
		c6_wasm_winsize_rows: () => 24,
		c6_wasm_winsize_cols: () => 80,
		c6_wasm_winsize_seq: () => 0,
		c6_wasm_poll_get: () => 0,
		c6_wasm_module_load: () => -E.ENOSYS,
		c6_wasm_module_start: () => -E.ENOSYS,
		c6_wasm_module_step: () => -E.ENOSYS,
		c6_wasm_module_exit: () => -E.ENOSYS,
		c6_wasm_getrandom: (buf, len) => {
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			mem().fill(0x5a, buf >>> 0, (buf >>> 0) + (len >>> 0));
			return len >>> 0;
		},

		c6_wasm_fs_open: (dirfd, p, plen, flags, mode) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			const nm = name(p, plen);
			st.opens += 1;
			if (nm === '/tmp/c6os-missing') return -E.ENOENT;
			return 9;
		},
		c6_wasm_fs_read: (fd, buf, len) => {
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			if (fd !== 9) return -E.EBADF;
			mem().fill(0x41, buf >>> 0, (buf >>> 0) + (len >>> 0));
			return len >>> 0;
		},
		c6_wasm_fs_write: (fd, buf, len) => {
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			return fd === 9 ? len >>> 0 : -E.EBADF;
		},
		c6_wasm_fs_close: (fd) => (fd === 9 ? 0 : -E.EBADF),
		c6_wasm_fs_fstat: (fd, s) => {
			if (fd !== 9) return -E.EBADF;
			if (!rangeOk(s >>> 0, 144)) return -E.EFAULT;
			fillStat(s, 0x81a4, 4096);
			return 0;
		},
		c6_wasm_fs_lseek: () => 0n,
		c6_wasm_fs_pread64: (fd, buf, len) => {
			if (fd !== 9) return -E.EBADF;
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			return len >>> 0;
		},
		c6_wasm_fs_getcwd: (buf, len) => {
			const p = buf >>> 0;
			const n = len >>> 0;
			if (n < 2) return -E.EERANGE_LIKE;
			if (!rangeOk(p, 2)) return -E.EFAULT;
			mem().set(Buffer.from('/\0', 'latin1'), p);
			return 1;
		},
		c6_wasm_fs_stat: (dirfd, p, plen, flags, s) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			const nm = name(p, plen);
			if (nm === '/tmp/c6os-missing') return -E.ENOENT;
			if (!rangeOk(s >>> 0, 144)) return -E.EFAULT;
			fillStat(s, 0x81a4, 4096);
			return 0;
		},
		c6_wasm_fs_access: (dirfd, p, plen) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			const nm = name(p, plen);
			return nm === '/tmp/c6os-missing' ? -E.ENOENT : 0;
		},
		c6_wasm_fs_mkdir: (dirfd, p, plen, mode) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			const nm = name(p, plen);
			return nm === '/tmp/c6os-exists' ? -E.EEXIST : 0;
		},
		c6_wasm_fs_getdents64: (fd, buf, count) => {
			if (fd !== 9) return -E.EBADF;
			if (!rangeOk(buf >>> 0, 24)) return -E.EFAULT;
			mem().fill(0, buf >>> 0, (buf >>> 0) + 24);
			dv().setBigUint64(buf >>> 0, 42n, true);
			return 24;
		},
		c6_wasm_fs_unlinkat: (dirfd, p, plen) =>
			rangeOk(p >>> 0, (plen >>> 0) + 1) ? 0 : -E.EFAULT,
		c6_wasm_fs_renameat: (od, op, opl, nd, np, npl) =>
			rangeOk(op >>> 0, (opl >>> 0) + 1) && rangeOk(np >>> 0, (npl >>> 0) + 1)
				? 0
				: -E.EFAULT,
		c6_wasm_fs_symlinkat: (t, tl, dirfd, p, plen) =>
			rangeOk(t >>> 0, (tl >>> 0) + 1) && rangeOk(p >>> 0, (plen >>> 0) + 1)
				? 0
				: -E.EFAULT,
		c6_wasm_fs_chmod: (dirfd, p, plen, mode) =>
			rangeOk(p >>> 0, (plen >>> 0) + 1) ? 0 : -E.EFAULT,
		c6_wasm_fs_fchmod: (fd) => (fd === 9 ? 0 : -E.EBADF),
		c6_wasm_fs_chdir: (dirfd, p, plen) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			return name(p, plen) === '/tmp/c6os-missing' ? -E.ENOENT : 0;
		},
		c6_wasm_fs_fchdir: (fd) => (fd === 9 ? 0 : -E.EBADF),
		c6_wasm_fs_umask: () => 0o022,
		c6_wasm_fs_statfs: (p, plen, s) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			return rangeOk(s >>> 0, 120) ? 0 : -E.EFAULT;
		},
		c6_wasm_fs_fstatfs: (fd, s) => {
			if (fd !== 9) return -E.EBADF;
			return rangeOk(s >>> 0, 120) ? 0 : -E.EFAULT;
		},
		c6_wasm_fs_statx: (dirfd, p, plen, flags, mask, s) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			return rangeOk(s >>> 0, 256) ? 0 : -E.EFAULT;
		},
		c6_wasm_fs_readlinkat: (dirfd, p, plen, buf, bufsiz) => {
			if (!rangeOk(p >>> 0, (plen >>> 0) + 1)) return -E.EFAULT;
			if (!rangeOk(buf >>> 0, bufsiz >>> 0)) return -E.EFAULT;
			mem().set(Buffer.from('tgt\0', 'latin1'), buf >>> 0);
			return Math.min(3, bufsiz >>> 0);
		},

		c6_wasm_setsockopt: () => 0,
		c6_wasm_getsockopt: (fd, lvl, opt, val, len) => {
			if (!rangeOk(len >>> 0, 4)) return -E.EFAULT;
			if (!rangeOk(val >>> 0, 4)) return -E.EFAULT;
			dv().setUint32(val >>> 0, 1, true); // TCP_NODELAY on
			return 0;
		},

		/* 页面宿主有 net-bridge relay，所以默认这里是"已连上的 TCP peer"：
		 * socket_open 给 fd 10、connect 成功、send/recv 有字节。--no-net 时
		 * 全部回 -ENOSYS，用来测"无 relay"那条真实分支（页面的默认态）。 */
		c6_wasm_socket_open: () => (opts.net ? 10 : -E.ENOSYS),
		c6_wasm_socket_close: () => 0,
		c6_wasm_socket_connect: () => (opts.net ? 0 : -E.ENOSYS),
		c6_wasm_socket_send: () => (opts.net ? 4 : -E.ENOSYS),
		c6_wasm_socket_recv: (fd, buf, len) => {
			if (!opts.net) return -E.ENOSYS;
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			return Math.min(len >>> 0, 4);
		},
		c6_wasm_socket_sendto: () => (opts.net ? 4 : -E.ENOSYS),
		c6_wasm_socket_recvfrom: (fd, buf, len, flags, addr, alen) => {
			if (!opts.net) return -E.ENOSYS;
			if (!rangeOk(buf >>> 0, len >>> 0)) return -E.EFAULT;
			if (!rangeOk(alen >>> 0, 4)) return -E.EFAULT;
			return Math.min(len >>> 0, 4);
		},
	};
	/* getcwd 的 ERANGE 是 34，前面 E 表里没有别名 —— 用数值兜底。 */
	impl.c6_wasm_fs_getcwd_erange = 34;
	return { imports: impl, state: st };
}

/* ---------------------------------------------------------------------------
 * 5. 探针
 * ------------------------------------------------------------------------ */
export function resetRegions(mem) {
	mem.set(Buffer.from('/etc/passwd\0', 'latin1'), P.str);
	mem.set(Buffer.from('/tmp/c6os-link\0', 'latin1'), P.str2);
	mem.set(Buffer.from('/tmp/c6os-missing\0', 'latin1'), P.absent);
	for (const [base, len] of REGION) mem.fill(0, base, base + len);
	/* recvfrom/sendto 的 addrlen：一个非零的合法 socklen_t。零会被内核按
	 * "长度非法"回 -EFAULT，那是探针的错，不是 ABI 的错。 */
	new DataView(mem.buffer).setUint32(P.addrlen, 16, true);
}

/* token -> 具体参数值；mode 决定指针/fd 槽是否被故意弄坏。 */
export function argValue(token, mode, ctx) {
	const ptrMode = (good) => {
		if (mode === 'null') return 0;
		if (mode === 'wild') return 0x40000000; // 窗口外的高地址
		if (mode === 'high') return good + 0x100000000; // 高 32 位非 0
		return good;
	};
	if (POINTER_TOKENS.has(token)) return ptrMode(P[token]);
	if (FD_TOKENS.has(token)) {
		if (mode === 'badfd') return 999;
		return token === 'fd0' ? 0 : token === 'fd1' ? 1 : token === 'fd9' ? 9 : 10;
	}
	if (mode === 'huge' && !token.startsWith('fd') && token !== 'at' &&
		token !== 'selfpid' && token !== 'tiocgwinsz' && token !== 'fgetfl') {
		/* 标量注入：指针/fd 保持合法，只把整数参数推到 int32 max，用来逼出
		 * 文档里的 -EINVAL/-ESRCH（"这个号有没有错误路径"）。 */
		return 0x7fffffff;
	}
	switch (token) {
		case 'zero': return 0;
		case 'one': return 1;
		case 'two': return 2;
		case 'four': return 4;
		case 'six': return 6;
		case 'eight': return 8;
		case 'len': return 16;
		case 'count': return 64;
		case 'at': return -100;
		case 'mode': return 0o644;
		case 'tiocgwinsz': return 0x5413;
		case 'fgetfl': return 3; // F_GETFL
		case 'selfpid': return ctx.selfPid;
		case 'robsize': return 24; // WASM_ROBUST_LIST_SIZE
		case 'rseqsize': return 32; // WASM_RSEQ_SIZE
		case 'rseqsig': return 0x53053053; // WASM_RSEQ_SIG
		case 'nnp': return 38; // PR_SET_NO_NEW_PRIVS
		default: throw new Error('unknown token ' + token);
	}
}

/** 探针模式：每一种都是一条独立的"这个号怎么坏"的证据。 */
export const PROBE_MODES = Object.freeze(['ok', 'null', 'wild', 'high', 'badfd', 'huge']);

/* ---------------------------------------------------------------------------
 * 6. 内核号矩阵（原 main() 的主体；CLI 只是打印器）
 *
 * 返回 { summary, kernel, importCount }：summary 的键/顺序与历史输出一致
 * （--json 的字节不变），gate 直接读 summary.rows / summary.gaps。
 * ------------------------------------------------------------------------ */
export function runMatrix(options = {}) {
	const c6os = path.resolve(
		options.c6os || process.env.WASM_LINUX_ABI_C6OS || DEFAULT_C6OS
	);
	if (!fs.existsSync(c6os)) {
		const err = new Error(
			`coverage-matrix: kernel wasm not found: ${c6os}\n` +
			'  build it with `make check-wasm-core`, or set WASM_LINUX_ABI_C6OS'
		);
		err.code = 'KERNEL_MISSING';
		throw err;
	}
	const opts = { net: options.net !== false };
	const inv = buildInventory();
	const bytes = fs.readFileSync(c6os);
	const module0 = new WebAssembly.Module(bytes);
	const { imports: importTypes } = parseImportTypes(bytes);

	/* 每个探针一个**全新内核实例**：close(9)、dup2(9,1)、dup3(9,1) 这类
	 * 探针会改掉 fd 行，共用一个实例会把后面的号污染成 EBADF（早期版本就
	 * 是这么把 fstat 误报成 errno-only 的）。实例化 ≈ 1 ms，363×5 个探针
	 * 仍然是秒级。 */
	const stubbed = new Set();
	function newKernel() {
		let instance = null;
		const host = makeHost(() => instance.exports.memory, opts);
		const env = {};
		for (const imp of importTypes) {
			const fn = host.imports[imp.name];
			const returnsI64 = imp.type.results[0] === 0x7e;
			if (typeof fn === 'function') env[imp.name] = fn;
			else {
				env[imp.name] = () => (returnsI64 ? 0n : 0);
				stubbed.add(imp.name);
			}
		}
		instance = new WebAssembly.Instance(module0, { env });
		const exp = instance.exports;
		const mem = () => new Uint8Array(exp.memory.buffer);
		resetRegions(mem());

		/* setup：宿主每跑一条 guest syscall 前会做的两件事 —— 分配/选择进程
		 * 槽、建 fd 行。不做这一步，kill/tkill/tgkill 只会回 ESRCH、fstat(9)
		 * 只会回 EBADF，矩阵会把"宿主没准备"误报成"内核不支持"。 */
		const setup = { slot: null, pid: null, opened: null };
		if (typeof exp.wasm_proc_alloc === 'function') {
			setup.slot = exp.wasm_proc_alloc(100, 0, 0);
			if (setup.slot >= 0 && typeof exp.wasm_proc_set_ids === 'function') {
				exp.wasm_proc_set_ids(setup.slot, 100, 100, 0);
			}
			if (setup.slot >= 0 && typeof exp.wasm_proc_select === 'function') {
				exp.wasm_proc_select(setup.slot);
			}
			setup.pid = 100;
		}
		const call = (nr, args) => {
			if (typeof exp.wasm_proc_select === 'function' && setup.slot !== null && setup.slot >= 0) {
				exp.wasm_proc_select(setup.slot);
			}
			return Number(exp.linux_syscall(BigInt(nr), ...args.map((v) => BigInt(v))));
		};
		return { exp, mem, call, setup };
	}

	/* 先跑一次，只为在报告里打印 setup 的三个事实。 */
	const probe0 = newKernel();
	const setup = { ...probe0.setup };
	resetRegions(probe0.mem());
	setup.opened = probe0.call(2, [P.str, 0, 0o644, 0, 0, 0]);
	const ctx = { selfPid: setup.pid === null ? 1 : setup.pid };

	/* fd 9 必须先真的 open 一次，否则 fstat/pread/getdents/close 的成功
	 * 路径根本不可达；每个探针实例各开一次。 */
	function openProbeFd(k) {
		resetRegions(k.mem());
		const fileFd = k.call(2, [P.str, 0, 0o644, 0, 0, 0]);
		/* 套接字族（42/44/45/54/55）需要一个**已连上的 socket 对象**：
		 * 假宿主 socket_open 给 fd 10，内核把它登记进对象表。只开文件不建
		 * socket 的话，那些号的成功路径永远不可达，矩阵会把"探针没准备"
		 * 误报成 ABI 缺口。 */
		const sockFd = k.call(41, [2, 1, 0, 0, 0, 0]); // AF_INET, SOCK_STREAM
		return { fileFd, sockFd };
	}

	let probeCount = 0;
	function probe(nr, mode) {
		const { tokens } = specFor(nr);
		const k = newKernel();
		probeCount += 1;
		const fds = openProbeFd(k);
		if (fds.fileFd !== 9) {
			/* open 本身失败说明实例化/宿主有问题，直接暴露而不是静默。 */
			throw new Error(`probe setup: open("/etc/passwd") -> ${fds.fileFd}`);
		}
		if (opts.net && fds.sockFd !== 10) {
			throw new Error(`probe setup: socket(AF_INET,SOCK_STREAM) -> ${fds.sockFd}`);
		}
		resetRegions(k.mem());
		try {
			return k.call(nr, tokens.map((t) => argValue(t, mode, ctx)));
		} catch (err) {
			return `trap:${err.message}`;
		}
	}

	const results = [];
	for (const row of inv.rows) {
		const { tokens, generic } = specFor(row.nr);
		const handled = row.bucket === 'handled';
		const r = {
			nr: row.nr, name: row.name, bucket: row.bucket, code: row.code,
			why: row.why, generic, valid: null, nullPtr: null, wildPtr: null,
			highPtr: null, badFd: null,
		};
		r.valid = probe(row.nr, 'ok');
		if (handled) {
			if (tokens.some((t) => POINTER_TOKENS.has(t))) {
				r.nullPtr = probe(row.nr, 'null');
				r.wildPtr = probe(row.nr, 'wild');
				r.highPtr = probe(row.nr, 'high');
			}
			if (tokens.some((t) => FD_TOKENS.has(t))) r.badFd = probe(row.nr, 'badfd');
			r.huge = probe(row.nr, 'huge');
		}
		const fault =
			r.nullPtr === -E.EFAULT || r.wildPtr === -E.EFAULT || r.highPtr === -E.EFAULT;
		const badfd = r.badFd === -E.EBADF;
		/* 标量注入只要拿到一个"文档 errno"（非 -ENOSYS 的负值）就算错误
		 * 路径已证明；成功或 -ENOSYS 都不算。 */
		const hugeErrno =
			typeof r.huge === 'number' && r.huge < 0 && r.huge !== -E.ENOSYS;
		r.faultPath = fault;
		r.badFdPath = badfd;
		if (!handled) {
			r.verdict = r.valid === -E.ENOSYS ? 'enforced-enosys' : 'UNEXPECTED';
		} else if (typeof r.valid === 'string' || typeof r.huge === 'string') {
			r.verdict = 'TRAP';
		} else if (r.valid >= 0) {
			r.verdict = fault || badfd || hugeErrno ? 'success+errno' : 'success-only';
		} else if (fault || badfd || hugeErrno) {
			r.verdict = 'errno-only';
		} else {
			r.verdict = 'no-evidence';
		}
		results.push(r);
	}

	/* ---- 可选：sancov 基本块命中（--cov）--------------------------------
	 * 只用插桩过的内核（tools/wasm-linux-abi/cov-build.sh 做出来的那份，
	 * 多出 lx_cov_count/lx_cov_bitmap 两个导出）。整套探针在**同一个**
	 * 实例里再跑一遍：guard 号是按首次命中顺序发的，跨实例不可比，所以
	 * 只能在一个实例里累加。fd 表会被探针改动，因此这个命中率只回答
	 * "问到了多少基本块"，不参与上面的判定。 */
	let covHit = null;
	const covKernel = options.cov ? newKernel() : null;
	if (covKernel && typeof covKernel.exp.lx_cov_count === 'function') {
		const k = covKernel;
		openProbeFd(k);
		for (const row of inv.rows) {
			const { tokens } = specFor(row.nr);
			for (const mode of PROBE_MODES) {
				const args = tokens.map((t) => argValue(t, mode, ctx));
				try {
					k.call(row.nr, args);
				} catch (err) { /* trap 也算命中：基本块已经进去过 */ }
			}
			resetRegions(k.mem());
		}
		covHit = k.exp.lx_cov_count();
	}

	/* ---- 汇总 ---------------------------------------------------------- */
	const counts = { handled: 0, rejected: 0, unknown: 0 };
	for (const r of inv.rows) counts[r.bucket] += 1;
	const handled = results.filter((r) => r.bucket === 'handled');
	const zeroHit = handled.filter((r) => r.verdict === 'no-evidence');
	const successOnly = handled.filter((r) => r.verdict === 'success-only');
	const errnoOnly = handled.filter((r) => r.verdict === 'errno-only');
	const good = handled.filter((r) => r.verdict === 'success+errno');
	const traps = results.filter((r) => r.verdict === 'TRAP');
	const unexpected = results.filter((r) => r.verdict === 'UNEXPECTED');
	const generic = handled.filter((r) => r.generic);
	const rejected = results.filter((r) => r.bucket === 'rejected');
	const unknown = results.filter((r) => r.bucket === 'unknown');

	const summary = {
		kernel: path.relative(REPO, c6os),
		counts,
		total: inv.rows.length,
		setup: {
			procSlot: setup.slot,
			procPid: setup.pid,
			openFd: setup.opened,
		},
		probes: probeCount,
		stubbedImports: [...stubbed],
		verdicts: {
			'success+errno': good.length,
			'success-only': successOnly.length,
			'errno-only': errnoOnly.length,
			'no-evidence': zeroHit.length,
		},
		gaps: {
			zeroHit: zeroHit.map((r) => ({ nr: r.nr, name: r.name, valid: r.valid })),
			successOnly: successOnly.map((r) => r.nr),
			errnoOnly: errnoOnly.map((r) => ({ nr: r.nr, name: r.name, valid: r.valid })),
			genericProbe: generic.map((r) => r.nr),
			unexpected: unexpected.map((r) => r.nr),
			unmapped: inv.unmapped,
		},
		rows: results,
	};

	summary.covHit = covHit;
	return { summary, kernel: c6os, importCount: importTypes.length };
}

/** 人类可读打印（与重构前的输出逐字一致；--json 走 JSON.stringify(summary)）。 */
export function printMatrix({ summary, importCount }, { json = false } = {}) {
	const fmt = (v) => {
		if (v === null || v === undefined) return '-';
		if (typeof v === 'string') return v;
		return v >= 0 ? String(v) : `${v}:${errnoName(v)}`;
	};
	if (json) {
		console.log(JSON.stringify(summary, null, 2));
		return;
	}
	const counts = summary.counts;
	const handled = summary.rows.filter((r) => r.bucket === 'handled');
	const rejected = summary.rows.filter((r) => r.bucket === 'rejected');
	const generic = handled.filter((r) => r.generic);
	const traps = summary.rows.filter((r) => r.verdict === 'TRAP');
	const unexpected = summary.rows.filter((r) => r.verdict === 'UNEXPECTED');
	const zeroHit = handled.filter((r) => r.verdict === 'no-evidence');
	const successOnly = handled.filter((r) => r.verdict === 'success-only');
	const errnoOnly = handled.filter((r) => r.verdict === 'errno-only');
	const good = handled.filter((r) => r.verdict === 'success+errno');
	const stubbed = summary.stubbedImports;

	console.log('# wasm-linux ABI coverage matrix');
	console.log(`kernel: ${summary.kernel}`);
	console.log(
		`imports: ${importCount}` +
		(stubbed.length ? ` (auto-stubbed: ${stubbed.join(',')})` : '')
	);
	console.log(
		`setup: proc_slot=${summary.setup.procSlot} pid=${summary.setup.procPid} ` +
		`open("/etc/passwd")=${summary.setup.openFd}`
	);
	console.log('');
	console.log('## inventory (x86-64 numbers in tools/wasm-abi/coverage.mjs)');
	console.log(
		`handled=${counts.handled} rejected=${counts.rejected} ` +
		`unknown=${counts.unknown} total=${summary.total}`
	);
	console.log(
		`handled-spec: bespoke=${handled.length - generic.length} generic=${generic.length}` +
		(summary.gaps.unmapped.length
			? ` unmapped=${summary.gaps.unmapped.map((u) => u.nr + ':' + u.reason).join(',')}`
			: '')
	);
	console.log('');
	console.log('## matrix (handled; value = ret or ret:errno)');
	const head = ['nr', 'name', 'code', 'valid', 'null', 'wild', 'high', 'badfd', 'verdict'];
	const w = [5, 18, 22, 14, 14, 14, 14, 14, 0];
	console.log(head.map((h, i) => (w[i] ? h.padEnd(w[i]) : h)).join(''));
	for (const r of handled) {
		const cells = [
			String(r.nr), r.name, r.code, fmt(r.valid), fmt(r.nullPtr), fmt(r.wildPtr),
			fmt(r.highPtr), fmt(r.badFd), r.verdict,
		];
		console.log(cells.map((c, i) => (w[i] ? c.slice(0, w[i] - 1).padEnd(w[i]) : c)).join(''));
	}
	console.log('');
	console.log('## rejected (impl.c6 lx_reject_nr: must be -ENOSYS, comment = the rule)');
	for (const r of rejected) {
		const why = r.why.length > 110 ? r.why.slice(0, 110) + '…' : r.why;
		console.log(
			`${String(r.nr).padEnd(5)}${r.name.padEnd(14)}${fmt(r.valid).padEnd(12)}${why}`
		);
	}
	console.log('');
	console.log('## gaps');
	const list = (xs, f) => '  ' + (xs.length ? xs.map(f).join(' ') : '(none)');
	console.log(`A. zero-hit (no success, no documented errno): ${zeroHit.length}`);
	console.log(list(zeroHit, (r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`));
	console.log(`B. success-only (no EFAULT/EBADF path proven): ${successOnly.length}`);
	console.log(list(successOnly, (r) => `${r.nr}:${r.name}`));
	console.log(`C. errno-only (no successful call reachable): ${errnoOnly.length}`);
	console.log(list(errnoOnly, (r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`));
	console.log(`D. generic-probe (success args not specified): ${generic.length}`);
	console.log(list(generic, (r) => `${r.nr}:${r.name}`));
	if (traps.length) console.log('E. traps: ' + traps.map((r) => `${r.nr}:${r.name}`).join(' '));
	if (unexpected.length) {
		console.log('F. bucket violation: ' + unexpected.map((r) => `${r.nr}:${r.name}`).join(' '));
	}
	console.log('');
	console.log(
		`matrix: handled=${counts.handled} rejected=${counts.rejected} ` +
		`unknown=${counts.unknown} total=${summary.total} ` +
		`success+errno=${good.length} success-only=${successOnly.length} ` +
		`errno-only=${errnoOnly.length} zero-hit=${zeroHit.length} ` +
		`enosys-proven=${rejected.length + summary.rows.filter((r) => r.bucket === 'unknown').length}`
	);
	if (summary.covHit !== null) {
		console.log(`sancov: hit=${summary.covHit} (本实例内发号的 guard 数；总数见 .cov.ll 里 ` +
			'__sanitizer_cov_trace_pc_guard 的调用点)');
	}
}

/** --strict 的缺口数（与重构前同口径：success-only 也算缺口）。 */
export function strictGapCount(summary) {
	const handled = summary.rows.filter((r) => r.bucket === 'handled');
	return summary.gaps.zeroHit.length +
		handled.filter((r) => r.verdict === 'success-only').length +
		summary.gaps.errnoOnly.length +
		summary.gaps.genericProbe.length +
		summary.rows.filter((r) => r.verdict === 'TRAP').length +
		summary.gaps.unexpected.length;
}

/* ---------------------------------------------------------------------------
 * 7. --page：页面链路的实测命中（adapter.stats().syscalls）
 *
 * 这一段回答"**今天**真实工作负载打到了哪些号"。它 boot 的是页面同一套栈
 * （adapter + vfs + tty-host + c6os.wasm + 提升后的 BusyBox guest），每条
 * 命令一个全新 ImageFs（/tmp 写入不串味），最后把每条命令的
 * stats().syscalls 并起来。key 是 adapter 自己的 normName 名字。
 *
 * `check-page-syscalls.mjs`（P0-2）把 PAGE_CORPUS 原样锁成基线：
 * 命令集、27 个号、52 个 handled-but-unreached 的 pending 清单。
 * ------------------------------------------------------------------------ */
export const PAGE_CORPUS = [
	['sh', '-c', 'echo hi | cat'], // pipe2 + fork + execve
	['cat', '/etc/passwd'],
	['cat', '/proc/cpuinfo'],
	['cat', '/proc/meminfo'],
	['ls', '-la', '/'],
	['ls', '-l', '/etc'],
	['grep', '-c', 'root', '/etc/passwd'],
	['grep', '-q', 'sshd', '/etc/services'],
	['sed', '-n', '1p', '/etc/passwd'],
	['awk', '-F:', '{print $1}', '/etc/passwd'],
	['cut', '-d:', '-f1,3', '/etc/passwd'],
	['sort', '/etc/passwd'],
	['uniq', '-c', '/etc/passwd'],
	/* 裸 `tr a-z A-Z` 会一直读 stdin：guest 的 stdin 是控制台且宿主没喂
	 * 字节时它不返回。用管道喂输入，顺便把 read(0) 的成功路径也带上。 */
	['sh', '-c', 'echo abc | tr a-z A-Z'],
	['head', '-n', '2', '/etc/group'],
	['tail', '-n', '1', '/etc/hosts'],
	['wc', '-l', '/etc/services'],
	['stat', '/etc/passwd'],
	['readlink', '/proc/self/exe'],
	['readlink', '-f', '/bin/sh'],
	['uname', '-a'],
	['id'],
	['date'],
	['df', '-h'],
	['free'],
	['ps'],
	['mount'],
	['sh', '-c', 'mkdir /tmp/x && cd /tmp/x && echo abc > f && cat f && ls -l && rm -rf /tmp/x'],
	['sh', '-c', 'cp /etc/passwd /tmp/p && cmp /etc/passwd /tmp/p && mv /tmp/p /tmp/q && rm /tmp/q'],
	['sh', '-c', 'ln -s /etc/passwd /tmp/l && readlink /tmp/l && rm /tmp/l'],
	['sh', '-c', 'touch /tmp/t; chmod 640 /tmp/t; ls -l /tmp/t; rm /tmp/t'],
	['sh', '-c', 'for f in /etc/hostname /etc/shells /etc/securetty; do [ -f "$f" ] && wc -l "$f"; done'],
	['sh', '-c', 'find /etc -name "pass*"'],
	['sh', '-c', 'printf "b\na\nc\n" | sort -r | head -n 2'],
	['sh', '-c', 'seq 1 5 | while read n; do echo "n=$n"; done'],
	['sh', '-c', 'echo $((1+2)) > /tmp/arith; cat /tmp/arith; rm /tmp/arith'],
	['sh', '-c', 'du -s /etc'],
	/* 第二类：非文件路径的 ABI 面。sleep 走 nanosleep(35)，ifconfig 走
	 * ioctl(16)，nslookup/nc 走 socket 族（41/42/44/45），gzip/tar 走
	 * 大块 read/write，kill -l / uptime / dmesg 走信号与 /proc。 */
	['sh', '-c', 'sleep 0.02'],
	['gzip', '-c', '/etc/hosts'],
	['tar', '-cf', '/dev/null', '/etc/hosts'],
	['pwd'],
	['env'],
	['which', 'sh'],
	['dmesg'],
	['uptime'],
	['kill', '-l'],
	['ifconfig'],
	['nslookup', 'localhost'],
	['nc', '-z', '127.0.0.1', '1'],
	['top', '-b', '-n', '1'],
];

/** 页面栈的产物（相对 dist）：缺一个都不是"可测的页面树"。 */
export const PAGE_ARTIFACTS = [
	'c6os/build/wasm-load/c6os.wasm',
	'build/busybox-sh-uya.wasm',
	'image/manifest.json',
];

/**
 * 跑页面语料，返回并集。离线、确定性：只读 dist 下的提交产物，不碰 docker
 * 与网络。
 *
 * @param {{dist?: string, corpus?: string[][], log?: (line: string) => void}} o
 * @returns {Promise<{dist, corpus, rows, perCmd, handledCovered, handledTotal,
 *   notHit, outsideAbi}>}
 */
export async function runPageCorpus(o = {}) {
	const dist = path.resolve(o.dist || path.join(REPO, 'web/x64-alpine'));
	const corpus = o.corpus || PAGE_CORPUS;
	const log = o.log || (() => {});
	const missing = PAGE_ARTIFACTS.filter((rel) => !fs.existsSync(path.join(dist, rel)));
	if (missing.length) {
		const err = new Error(
			`coverage-matrix --page: ${dist} is not a staged page tree\n` +
			`  missing: ${missing.join(', ')}\n` +
			'  stage it with `node tools/wasm-browser/build-x64-alpine.mjs`'
		);
		err.code = 'PAGE_TREE_MISSING';
		throw err;
	}
	const { pathToFileURL } = await import('node:url');
	const load = (name) => import(pathToFileURL(path.join(dist, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } = await load('tty-layout.mjs');

	const c6osWasm = fs.readFileSync(path.join(dist, 'c6os/build/wasm-load/c6os.wasm'));
	const guestWasm = fs.readFileSync(path.join(dist, 'build/busybox-sh-uya.wasm'));
	const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'image/manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(dist, 'image', manifest.blob || 'image.bin'));

	function drain(sab) {
		const views = attachTtyViews(sab);
		const head = Atomics.load(views.ctrl, I.OUT_HEAD);
		const tail = Atomics.load(views.ctrl, I.OUT_TAIL);
		let pos = tail;
		let remaining = head - tail;
		const chunks = [];
		while (remaining > 0) {
			const chunk = Math.min(remaining, TTY_LAYOUT.outputCap);
			const start = pos & TTY_LAYOUT.outputMask;
			const first = Math.min(chunk, TTY_LAYOUT.outputCap - start);
			chunks.push(Buffer.from(views.output.subarray(start, start + first)));
			if (chunk > first) chunks.push(Buffer.from(views.output.subarray(0, chunk - first)));
			pos += chunk;
			remaining -= chunk;
		}
		Atomics.store(views.ctrl, I.OUT_TAIL, head);
		return Buffer.concat(chunks).toString('utf8');
	}

	const x86 = loadX86Table();
	const nrByName = new Map();
	for (const [nr, nm] of x86) if (!nrByName.has(nm)) nrByName.set(nm, nr);
	/* adapter 的 normName 里还有几个不在 x86-64 表里的名字：它们是页面
	 * 软 MMU / 进程层**在 linux_syscall 之上**自己接的号，补上以免被当成
	 * "未知号"。见报告最后的 reached-but-not-in-ABI 一行。 */
	const EXTRA = {
		lstat: 6, mmap: 9, mprotect: 10, munmap: 11, writev: 20,
		clone: 56, fork: 57, vfork: 58, execve: 59, wait4: 61, arch_prctl: 158,
		getitimer: 36, alarm: 37, setitimer: 38, syscall_53: 53,
		c6os_module_run: 0x434f5301,
	};
	for (const [nm, nr] of Object.entries(EXTRA)) if (!nrByName.has(nm)) nrByName.set(nm, nr);

	const hits = new Map();
	const perCmd = [];
	for (const cmd of corpus) {
		log(`[page] ${cmd.join(' ')}`);
		const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
		const sab = createTtySab();
		const tty = new SabTty(sab, { log: () => {} });
		let rt = null;
		let rc = null;
		let out = '';
		try {
			rt = await createRuntime({
				c6osWasm, guestWasm, image, fs: image.fs, tty, argv: cmd, log: () => {},
			});
			const res = rt.run();
			rc = res.exitCode;
			out = drain(sab).replace(/\r\n/g, '\n');
		} catch (err) {
			rc = 'error:' + err.message;
		}
		const stats = rt ? rt.stats() : null;
		const syscalls = (stats && stats.syscalls) || {};
		const names = [];
		for (const [nm, count] of Object.entries(syscalls)) {
			let nr = nrByName.has(nm) ? nrByName.get(nm) : undefined;
			const m = /^syscall_(\d+)$/.exec(nm);
			if (nr === undefined && m) nr = Number(m[1]);
			if (nr === undefined) continue;
			const key = Number(nr);
			const row = hits.get(key) || { name: nm, count: 0, cmds: new Set() };
			row.count += count;
			row.cmds.add(cmd.join(' '));
			hits.set(key, row);
			names.push(nm);
		}
		perCmd.push({ cmd: cmd.join(' '), rc, numbers: names.sort(), out: out.slice(-200) });
	}

	const rows = [...hits.entries()].sort((a, b) => a[0] - b[0]);
	const inv = buildInventory();
	const handled = inv.rows.filter((r) => r.bucket === 'handled').map((r) => r.nr);
	const notHit = handled.filter((nr) => !hits.has(nr));
	const outside = rows.filter(([nr]) => !handled.includes(nr));

	return {
		dist,
		corpus,
		rows,
		perCmd,
		handledTotal: handled.length,
		handledCovered: handled.length - notHit.length,
		notHit,
		outsideAbi: outside.map(([nr, r]) => ({ nr, name: r.name })),
	};
}

/** --page 的人类可读 / --json 打印（与重构前一致）。 */
export function printPage(result, { json = false } = {}) {
	const { dist, corpus, rows, perCmd, handledTotal, handledCovered, notHit, outsideAbi } = result;
	if (json) {
		console.log(JSON.stringify({
			dist: path.relative(REPO, dist),
			commands: corpus.length,
			rows: rows.map(([nr, r]) => ({ nr, name: r.name, count: r.count, cmds: [...r.cmds] })),
			handledCovered,
			handledTotal,
			notHit,
			outsideAbi,
			perCmd,
		}, null, 2));
		return;
	}
	console.log('# page-side syscall hits (adapter.stats().syscalls, union over the corpus)');
	console.log(`dist: ${path.relative(REPO, dist)}  commands: ${corpus.length}`);
	console.log('');
	console.log('nr    name                 count  cmds');
	for (const [nr, row] of rows) {
		console.log(
			String(nr).padEnd(6) + row.name.padEnd(20) + String(row.count).padEnd(7) + row.cmds.size
		);
	}
	console.log('');
	console.log('## per command');
	for (const c of perCmd) {
		console.log(`${String(c.rc).padEnd(6)} ${c.cmd.slice(0, 44).padEnd(46)} ${c.numbers.join(',')}`);
	}
	console.log('');
	console.log(`page-hits: ${rows.length} distinct numbers, handled-covered=` +
		`${handledCovered}/${handledTotal}`);
	console.log(`handled-but-not-reached: ${notHit.length}`);
	console.log('  ' + notHit.join(' '));
	console.log(`reached-but-not-in-ABI (served above linux_syscall): ${outsideAbi.length}`);
	console.log('  ' + outsideAbi.map((r) => `${r.nr}:${r.name}`).join(' '));
}

/* ---------------------------------------------------------------------------
 * 8. CLI（只有直接运行本文件时才跑；被 gate import 时一个字节都不打印）
 * ------------------------------------------------------------------------ */
async function cli() {
	const argv = process.argv.slice(2);
	const JSON_OUT = argv.includes('--json');
	const STRICT = argv.includes('--strict');
	if (argv.includes('--page')) {
		let dist = path.join(REPO, 'web/x64-alpine');
		const di = argv.indexOf('--dist');
		if (di >= 0) dist = path.resolve(argv[di + 1]);
		/* --limit N / --only I：诊断用。每条命令可能卡在 guest 里（例如一个
		 * 等 stdin 的 applet），所以先打印进度再跑，卡住时能定位到具体命令。 */
		const limIdx = argv.indexOf('--limit');
		const onlyIdx = argv.indexOf('--only');
		const corpus = onlyIdx >= 0
			? [PAGE_CORPUS[Number(argv[onlyIdx + 1])]]
			: limIdx >= 0 ? PAGE_CORPUS.slice(0, Number(argv[limIdx + 1])) : PAGE_CORPUS;
		let result;
		try {
			result = await runPageCorpus({
				dist,
				corpus,
				log: JSON_OUT ? () => {} : (line) => console.error(line),
			});
		} catch (err) {
			console.error(err.message);
			process.exit(2);
		}
		printPage(result, { json: JSON_OUT });
		return;
	}
	let matrix;
	try {
		matrix = runMatrix({
			c6os: process.env.WASM_LINUX_ABI_C6OS || DEFAULT_C6OS,
			net: !argv.includes('--no-net'),
			cov: argv.includes('--cov'),
		});
	} catch (err) {
		console.error(err.message);
		process.exit(2);
	}
	printMatrix(matrix, { json: JSON_OUT });
	if (STRICT) {
		const gapCount = strictGapCount(matrix.summary);
		if (gapCount > 0) {
			console.error(`coverage-matrix: ${gapCount} gap(s) under --strict`);
			process.exit(1);
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await cli();
}
