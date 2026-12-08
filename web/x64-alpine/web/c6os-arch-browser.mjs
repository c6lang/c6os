/* SPDX-License-Identifier: MIT */
/*
 * c6os-arch-browser.mjs — c6os 的 browser 端适配层（docs/c6os-arch.md §4.1，
 * 契约 v1）。两件事，界面很清楚：
 *
 *   1. 宿主绑定工厂。页面 Worker（web/x64-alpine/web/worker.js）现在通过
 *      `createBrowserArch({ sab, log, relayUrl, dohEndpoints, workerUrl })`
 *      构造它的三件宿主件：
 *        createTty()  -> SabTty（tty-host.mjs，SAB 控制台 + 行规程）
 *        createNet()  -> createNetBridge（net-bridge.mjs，浏览器网络桥）
 *        createFs()   -> MountedFs(ImageFs)（vfs.mjs + hostdir-mount.mjs）
 *      参数与返回值和 worker.js 原来逐字节一致，只是多了一个单一入口，
 *      这样"浏览器端到底怎么启动 c6os"只写在一处，而不是散在 Worker 里。
 *      本文件因此必须是**浏览器安全**的：没有 `node:` import，没有顶层
 *      process / fs / Buffer。下面的 `run()` 是 Node 侧验收，它用到的一切
 *      node 内建模块都在函数体里 `await import()`，模块图里没有它们。
 *
 *   2. `run()` —— 真的把这一页启动起来并交回证据：stage 页面到
 *      build/arch-dist → startPagesServer（GitHub Pages 语义，无 COOP/COEP，
 *      隔离靠 coi-serviceworker.js）→ headless Chromium（CDP）→ 等客机
 *      ash 的提示符 → 由页面自己的唯一输入通路（`__C6OS.type()` 写 SAB IN
 *      ring，和 xterm 同一路径）敲一条命令 → 等客机自己打印的字节。
 *      证据里的 marker 必须是客机算出来的：命令是
 *      `echo c6os-arch-browser $((40+2))`，回显里只有 `$((40+2))`，
 *      输出里才有 `c6os-arch-browser 42` —— 页面侧没有任何静态文案能冒充它。
 *
 * kernelSources 为什么只有 kernel/tick.c6：这一页跑的 c6os.wasm 是仓库里
 * 提交的产物 `web/x64-alpine/c6os/build/wasm-load/c6os.wasm`，Makefile 用
 * WASM_LOAD_SRCS 编它（WASM_SRCS 去掉 tests/wasm/wasm_core_main.c6，换成
 * tests/wasm/wasm_load_main.c6）。那份清单里 kernel/ 目录下只有
 * kernel/tick.c6，其余是 port/wasm/*.c6 与 abi/wasm-linux/*.c6（不在
 * kernel/ 下；docs §5 的并集/交集按 kernel 目录递归计算）。describe() 不能
 * 在浏览器里读 Makefile，所以这份清单硬编码在这里，与 Makefile 同版本维护；
 * 内核产物本身的 sha256/字节数由 run() 现场算，二者一起交给读者判断。
 */
import { MountedFs } from './hostdir-mount.mjs';
import { createNetBridge } from './net-bridge.mjs';
import { SabTty } from './tty-host.mjs';
import { ImageFs } from './vfs.mjs';

/* ---- 契约 v1 常量 ------------------------------------------------------- */
/* 与 web/x64-alpine/web/c6os-arch-contract.mjs 的 ARCH_CONTRACT_VERSION 同值。
 * 这里刻意**不**静态 import 契约模块：本文件同时被页面 Worker 引入，静态
 * 依赖会让"契约模块尚未落地/尚未 stage"的树连 describe() 都加载不了，而
 * 一致性应该由校验方（tools/c6os-arch 的 conform/contract.test.mjs 与
 * tools/c6os-arch/browser.test.mjs）用真正的契约模块来断言，不是靠 import
 * 副作用。 */
export const id = 'c6os-arch-browser';
export const contract = 1;
/* 契约 v1 也把 kind 放在**模块级**（conform 用 arch.kind 校验，而不是只信
 * describe().kind）：这一端是 wasm 宿主，不是裸机。 */
export const kind = 'wasm-host';

/* 这一端的仓库相对事实。ENTRY 是页面 Worker（本模块的第一个消费者），
 * 内核/客机产物是 run() 的证据对象，portLayer 是 docs §3.2 要求"必须存在"
 * 的启动层（.wasm 作为产物路径也列进来，conform 只要求非空字符串）。 */
const ENTRY = 'web/x64-alpine/web/worker.js';
const KERNEL_ARTIFACT = 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm';
const GUEST_ARTIFACT = 'web/x64-alpine/image/image-uya.c6img.gz';
const BUSYBOX_WASM_ARTIFACT = 'web/x64-alpine/build/busybox-sh-uya.wasm';

const portLayer = Object.freeze([
	'web/x64-alpine/web/worker.js',
	'web/x64-alpine/web/c6os-arch-browser.mjs',
	'web/x64-alpine/web/adapter.mjs',
	'web/x64-alpine/web/tty-host.mjs',
	'web/x64-alpine/web/net-bridge.mjs',
	'web/x64-alpine/web/vfs.mjs',
	'web/x64-alpine/web/hostdir-mount.mjs',
	KERNEL_ARTIFACT,
]);

/* 这份 c6os.wasm 的编译清单（Makefile 的 WASM_LOAD_SRCS）：WASM_SRCS 去掉
 * P2 的 app hook（tests/wasm/wasm_core_main.c6），换成 P3 的 load hook
 * （tests/wasm/wasm_load_main.c6）。kernel/ 目录下只有 kernel/tick.c6，其余
 * 是 port/wasm/*.c6 与 abi/wasm-linux/*.c6；docs/PROVENANCE.md 对产物
 * `kernel-c6os-wasm`（556,732 B）记录的也正是这几个目录。node 端跑的是同一份
 * 产物，所以两边清单必须相同，否则"两个 wasm 端共用同一份内核"在复用表里无法
 * 互证（docs §5）。describe() 不能在浏览器里读 Makefile，清单硬编码于此，与
 * Makefile 同版本维护；产物自己的 sha256/字节数由 run() 现场算。 */
const kernelSources = Object.freeze([
	'kernel/tick.c6',
	'port/wasm/port_wasm.c6',
	'port/wasm/c6os_wasm.c6',
	'abi/wasm-linux/wasm_syscall.c6',
	'abi/wasm-linux/wasm_linux_abi.c6',
	'tests/wasm/wasm_load_main.c6',
]);

/* net-worker.bundle.js 与本文件同目录（页面把两者一起 stage 到 dist/web/），
 * 所以这个默认值与 worker.js 原来手写的
 * `new URL('./net-worker.bundle.js', import.meta.url)` 得到同一个 href
 * （query 属于 base 的 path 段，相对解析时会被丢掉）。 */
const NET_WORKER_URL = new URL('./net-worker.bundle.js', import.meta.url).href;

/* ---- 能力探测（不抛异常，Node 与浏览器都能算） -------------------------- */
/* notes 与 capabilities 的区别：capabilities 是"这一端在架构上提供什么"
 * （页面确实有 tty/fs/net/cache/clock/process，内核不能在页面里重编所以
 * build:false）；archCapabilities() 是"当前宿主真的支持什么"——Node 里没有
 * Worker/navigator，Tee/OPFS 就不存在，浏览器里全为 true。 */
function detectCapabilities(env) {
	const e = env && typeof env === 'object' ? env : {};
	const hasWorker = typeof e.Worker === 'function';
	const hasSab = typeof e.SharedArrayBuffer === 'function';
	const nav = e.navigator && typeof e.navigator === 'object' ? e.navigator : null;
	const opfs = !!(nav && nav.storage && typeof nav.storage.getDirectory === 'function');
	const socket = typeof e.WebSocket === 'function';
	const isolated = e.crossOriginIsolated === true;
	const clockValue = e.Date || (typeof Date === 'undefined' ? null : Date);
	const wasmValue = e.WebAssembly || (typeof WebAssembly === 'undefined' ? null : WebAssembly);
	const clock = clockValue !== null && typeof clockValue === 'function';
	const wasm = wasmValue !== null && typeof wasmValue === 'object';
	return {
		caps: {
			/* 控制台 TTY 是一对 SAB 环 + 一个 Worker：两样都要。 */
			tty: hasWorker && hasSab,
			/* fs/cache 的"持久"那半是 OPFS；镜像 VFS 本身永远在。 */
			fs: opfs,
			/* 网络桥跑在嵌套 Worker 里，出口是 WebSocket（relay/DoH）。 */
			net: hasWorker && socket,
			cache: opfs,
			clock: clock === true,
			process: wasm === true,
		},
		env: {
			Worker: hasWorker,
			sharedArrayBuffer: hasSab,
			opfs,
			webSocket: socket,
			crossOriginIsolated: isolated,
		},
	};
}

/** 六个能力位，纯探测、不抛异常（env 默认 globalThis）。 */
export function archCapabilities(env = globalThis) {
	return detectCapabilities(env).caps;
}

/* ---- 描述符（docs §3.2，纯函数：不落盘、不启动进程） -------------------- */
export function describe(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	const env = opts.env === undefined ? globalThis : opts.env;
	const detected = detectCapabilities(env);
	return {
		id,
		contract,
		kind: 'wasm-host',
		runtime: 'wasm32-unknown-unknown',
		entry: ENTRY,
		portLayer: portLayer.slice(),
		kernelSources: kernelSources.slice(),
		/* 规范入口就是 c6os 的 i64 `linux.syscall`（x86_64 号 / -errno /
		 * x86_64 结构）；客机是 Alpine BusyBox，由 x64lang 提升成 wasm。 */
		linuxAbi: { supported: true, entry: 'linux.syscall', guest: 'alpine-busybox', reason: '' },
		capabilities: { tty: true, fs: true, net: true, cache: true, clock: true, process: true, build: false },
		/* 页面不能重编内核：跑的是仓库里提交的 c6os.wasm 产物（build:false）。 */
		requires: {
			tools: ['node', 'chromium'],
			artifacts: [KERNEL_ARTIFACT, BUSYBOX_WASM_ARTIFACT, GUEST_ARTIFACT],
		},
		/* 能力探测结果（真正的"这个宿主现在支持什么"）。 */
		notes: {
			...detected.env,
			...detected.caps,
		},
	};
}

/* ---- 宿主绑定工厂（模块级，契约 v1 的 WASM_HOST_FACTORIES） ------------- */
/* conform() 要求 wasm-host 端在**模块上**导出 createTty/createFs/createNet，
 * 所以这三个就是本端真正的构造器；createBrowserArch() 只是把这一端的默认值
 * （SAB / log / relay / workerUrl）绑定好后转发给它们。三者各自保持 worker.js
 * 原来的调用形状：
 *   createTty({sab, log})              -> new SabTty(sab, { log })
 *   createNet({workerUrl?, config})    -> createNetBridge({ workerUrl, config, readyTimeoutMs: 2500 })
 *   createFs(manifest, blob, {log})    -> new MountedFs(new ImageFs(manifest, blob), { log })
 * 没有新增行为。 */
const noop = () => {};

export function createTty(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	return new SabTty(opts.sab, {
		log: typeof opts.log === 'function' ? opts.log : noop,
	});
}

export async function createNet(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	const config = opts.config && typeof opts.config === 'object' ? opts.config : {};
	return createNetBridge({
		workerUrl: opts.workerUrl ? String(opts.workerUrl) : NET_WORKER_URL,
		config: {
			relayUrl: String(config.relayUrl == null ? '' : config.relayUrl),
			dohEndpoints: Array.isArray(config.dohEndpoints) ? config.dohEndpoints : undefined,
		},
		readyTimeoutMs: 2500,
	});
}

export function createFs(manifest, blob, options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	return new MountedFs(new ImageFs(manifest, blob), {
		log: typeof opts.log === 'function' ? opts.log : noop,
	});
}

/* worker.js 的入口：把这一端的默认值（SAB、log、relay、net worker URL）绑在
 * 上面三个构造器上。参数与返回值与原来逐字节一致。 */
export function createBrowserArch(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	const log = typeof opts.log === 'function' ? opts.log : noop;
	const arch = {
		id,
		contract,
		kind,
		sab: opts.sab || null,
		log,
		env: opts.env === undefined ? globalThis : opts.env,
		relayUrl: String(opts.relayUrl == null ? '' : opts.relayUrl),
		dohEndpoints: Array.isArray(opts.dohEndpoints) ? opts.dohEndpoints : undefined,
		workerUrl: opts.workerUrl ? String(opts.workerUrl) : NET_WORKER_URL,
		locationUrl: opts.locationUrl ? String(opts.locationUrl) : '',
		describe(describeOptions = {}) {
			return describe({ env: arch.env, ...describeOptions });
		},
		createTty(ttyOptions = {}) {
			const given = ttyOptions && typeof ttyOptions === 'object' ? ttyOptions : {};
			return createTty({
				...given,
				sab: given.sab === undefined ? arch.sab : given.sab,
				log: typeof given.log === 'function' ? given.log : arch.log,
			});
		},
		createNet(netOptions = {}) {
			const given = netOptions && typeof netOptions === 'object' ? netOptions : {};
			const config = given.config && typeof given.config === 'object' ? given.config : {};
			return createNet({
				workerUrl: given.workerUrl ? String(given.workerUrl) : arch.workerUrl,
				config: {
					relayUrl: String(config.relayUrl == null ? arch.relayUrl : config.relayUrl),
					dohEndpoints: Array.isArray(config.dohEndpoints)
						? config.dohEndpoints
						: arch.dohEndpoints,
				},
			});
		},
		createFs(manifest, blob, fsOptions = {}) {
			const given = fsOptions && typeof fsOptions === 'object' ? fsOptions : {};
			return createFs(manifest, blob, {
				log: typeof given.log === 'function' ? given.log : arch.log,
			});
		},
	};
	return arch;
}

/* ---- 计划（docs §3.3，纯函数） ------------------------------------------ */
/* 三个步骤就是 run() 实做的那三步；唯一会在验收期挡住这一端的是
 * Chromium（run() 用 ECHROMIUM 报告），这里不做文件系统探测，保持纯函数。 */
export function plan(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	const root = String(opts.root || '.');
	const dist = String(opts.dist || 'build/arch-dist');
	return {
		arch: id,
		contract,
		steps: [
			{
				name: 'stage',
				cmd: 'node',
				args: ['tools/wasm-browser/build-x64-alpine.mjs', '--root', dist, '--quiet'],
				cwd: root,
				writes: [dist],
			},
			{
				name: 'serve',
				cmd: 'node',
				args: ['tools/wasm-browser/serve-pages.mjs', '--root', dist],
				cwd: root,
				writes: [],
			},
			{
				name: 'boot',
				cmd: process_free_chromium(),
				args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
					'--remote-debugging-port=0', '<tmp-user-data-dir>', '<page url>'],
				cwd: root,
				writes: [],
			},
		],
		artifacts: [
			{ path: KERNEL_ARTIFACT, minBytes: 10000, optional: false },
			{ path: BUSYBOX_WASM_ARTIFACT, minBytes: 100000, optional: true },
			{ path: GUEST_ARTIFACT, minBytes: 1000000, optional: false },
		],
		/* 缺 chromium 时 run() 返回 ran:false / ECHROMIUM；plan() 不探测设备。 */
		blockers: [],
	};
}

/* plan() 要描述 chromium 这条命令，但浏览器里没有 process。下面这个小函数
 * 只在 process 存在时读环境变量，否则给默认路径。 */
function process_free_chromium() {
	try {
		if (typeof process !== 'undefined' && process.env && process.env.CHROMIUM) {
			return String(process.env.CHROMIUM);
		}
	} catch {
		/* 浏览器/沙箱：没有 process */
	}
	return '/usr/bin/chromium';
}

/* ---- Node 侧（run() 用；所有 node 内建模块都在函数体里动态载入） -------- */

/** 一次性载入 run() 需要的 node 内建模块。浏览器永远不会调用它。 */
async function nodeDeps() {
	const [childProcess, fs, os, path, url, crypto] = await Promise.all([
		import('node:child_process'),
		import('node:fs'),
		import('node:os'),
		import('node:path'),
		import('node:url'),
		import('node:crypto'),
	]);
	return {
		spawn: childProcess.spawn,
		fsp: fs.promises,
		os: os.default || os,
		path: path.default || path,
		fileURLToPath: url.fileURLToPath,
		pathToFileURL: url.pathToFileURL,
		sha256: (bytes) => crypto.createHash('sha256').update(bytes).digest('hex'),
	};
}

/** 仓库根：本文件在 web/x64-alpine/web/ 下，往上三层。 */
async function repoRootPath() {
	const [url, path] = await Promise.all([import('node:url'), import('node:path')]);
	const pathMod = path.default || path;
	return pathMod.resolve(
		pathMod.dirname(url.fileURLToPath(import.meta.url)), '..', '..', '..');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 去掉 ANSI（SGR/光标）与 OSC 序列：断言必须在纯文本上做。 */
function stripAnsi(text) {
	return String(text == null ? '' : text)
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '');
}

/** 证据里的人读字段：最多保留 max 字节，超出时保留尾部（最近的输出）。 */
function truncate(text, max = 8192) {
	const s = String(text == null ? '' : text);
	if (s.length <= max) return s;
	return '…' + s.slice(s.length - max);
}

function lastLines(text, count) {
	const lines = String(text == null ? '' : text).trimEnd().split(/\r?\n/);
	return lines.slice(Math.max(0, lines.length - count)).join(' | ');
}

function messageOf(err) {
	return String((err && (err.message || err)) || err);
}

/** 跑一个子进程到结束，收集（截断的）输出与退出码。 */
async function runCommand(spawn, command, args, options = {}) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(command, args, {
				cwd: options.cwd || undefined,
				env: options.env || undefined,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			resolve({ exitCode: -1, output: messageOf(err), timedOut: false });
			return;
		}
		let output = '';
		const collect = (buf) => {
			output += String(buf);
			if (output.length > 65536) output = output.slice(-65536);
		};
		child.stdout.on('data', collect);
		child.stderr.on('data', collect);
		let timedOut = false;
		const timer = options.timeoutMs
			? setTimeout(() => {
				timedOut = true;
				try { child.kill('SIGKILL'); } catch { /* already gone */ }
			}, options.timeoutMs)
			: null;
		const done = (code) => {
			if (timer) clearTimeout(timer);
			resolve({ exitCode: Number.isInteger(code) ? code : -1, output, timedOut });
		};
		child.once('error', (err) => {
			output += messageOf(err);
			done(-1);
		});
		child.once('close', (code) => done(code));
	});
}

/** 等子进程退出（最多 ms），用于 finally 里确定已杀掉 chromium。 */
async function waitExit(child, ms) {
	if (!child || child.exitCode !== null) return;
	await new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		child.once('exit', () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

/** 一个极小的 CDP 客户端（只要 Runtime/Page/Input 三组命令）。 */
function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		const listeners = new Map();
		let nextId = 1;
		let opened = false;
		let closed = false;
		const api = {
			send(method, params = {}) {
				if (closed) return Promise.reject(new Error('CDP socket closed before ' + method));
				const id = nextId++;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						rej(new Error('CDP timeout: ' + method));
					}, 60000);
					pending.set(id, {
						resolve: (value) => { clearTimeout(timer); res(value); },
						reject: (err) => { clearTimeout(timer); rej(err); },
					});
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() {
				try { ws.close(); } catch { /* already closed */ }
			},
		};
		ws.addEventListener('open', () => { opened = true; resolve(api); });
		ws.addEventListener('error', () => {
			if (!opened) reject(new Error('DevTools websocket error'));
		});
		ws.addEventListener('close', () => {
			closed = true;
			for (const entry of pending.values()) entry.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg.id) {
				const entry = pending.get(msg.id);
				if (!entry) return;
				pending.delete(msg.id);
				if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
				else entry.resolve(msg.result);
			} else if (msg.method) {
				for (const fn of listeners.get(msg.method) || []) {
					try { fn(msg.params || {}); } catch { /* a listener never breaks CDP */ }
				}
			}
		});
	});
}

/** Chromium 把调试端口写在自己的 user-data-dir 里（--remote-debugging-port=0）。 */
async function waitDevToolsPort(fsp, path, profileDir, timeoutMs) {
	const file = path.join(profileDir, 'DevToolsActivePort');
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const text = await fsp.readFile(file, 'utf8');
			const port = parseInt(String(text).split(/\r?\n/)[0], 10);
			if (Number.isInteger(port) && port > 0) return port;
		} catch { /* not written yet */ }
		await sleep(50);
	}
	throw new Error('chromium did not write DevToolsActivePort under ' + profileDir);
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (res.ok) {
				const list = await res.json();
				const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* browser still starting */ }
		await sleep(100);
	}
	throw new Error('no CDP page target on port ' + port);
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: false, userGesture: false,
	});
	if (result && result.exceptionDetails) {
		const details = result.exceptionDetails;
		throw new Error('page exception: ' + (details.exception && details.exception.description
			? details.exception.description : details.text));
	}
	return result && result.result ? result.result.value : undefined;
}

/** 轮询一个页面表达式直到谓词为真；超时抛出带最后一次读数的错误。 */
async function waitFor(cdp, expression, predicate, deadline, label) {
	let last;
	let lastError = '';
	for (;;) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch (err) {
			lastError = messageOf(err);
		}
		if (Date.now() >= deadline) {
			throw new Error('timeout waiting for ' + label +
				' (last=' + JSON.stringify(last).slice(0, 600) +
				(lastError ? ', lastError=' + lastError : '') + ')');
		}
		await sleep(120);
	}
}

/* 页面验收面（page.js 的 window.__C6OS）：termText 是 Worker 收到的每一个
 * 字节（客机输出 + 行规程回显），status 是 SAB 计数快照。 */
const TERM_EXPR = 'String(window.__C6OS ? window.__C6OS.termText() : "")';
const STATUS_EXPR = '(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return { error: String(e) }; } })()';

/* 那条命令和它的回显必须**不同**：输入里是 `$((40+2))`，输出里是 `42`。
 * 只有客机 ash 真的执行了算术替换，字符串 `c6os-arch-browser 42` 才会出现。 */
const MARKER_WORD = 'c6os-arch-browser';
const MARKER_COMMAND = 'echo ' + MARKER_WORD + ' $((40+2))';
const MARKER_TEXT = MARKER_WORD + ' 42';

/* 页面不得暴露任何命令执行面（和 check-shell-agent.mjs 同一条规则）。 */
const FORBIDDEN_API = ['exec', 'eval', 'run', 'runCommand', 'spawn', 'system', 'shell'];

/* ---- run()（docs §3.4 证据；真的启动这一页） ---------------------------- */
export async function run(options = {}) {
	const opts = options && typeof options === 'object' ? options : {};
	const started = Date.now();
	const deps = await nodeDeps();
	const path = deps.path;
	const root = path.resolve(opts.root ? String(opts.root) : await repoRootPath());
	const dist = opts.dist ? path.resolve(String(opts.dist)) : path.join(root, 'build', 'arch-dist');
	const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
		? Math.floor(opts.timeoutMs)
		: 120000;
	const quiet = opts.quiet === true;
	/* Progress goes to stderr, never stdout: `--json` must stay one parseable
	 * document on stdout (the human lines are diagnostics, not evidence). */
	const say = (line) => {
		if (quiet) return;
		try { process.stderr.write('[c6os-arch-browser] ' + line + '\n'); } catch { /* no tty */ }
	};

	const commands = [];
	const checks = [];
	const addCheck = (name, ok, detail) => {
		checks.push({ name, ok: ok === true, detail: String(detail == null ? '' : detail) });
		return ok === true;
	};
	const base = (extra) => Object.assign({
		arch: id,
		contract,
		ran: false,
		ok: false,
		kernel: { source: 'wasm', artifact: KERNEL_ARTIFACT, sha256: '', bytes: 0, sources: kernelSources.slice() },
		linuxAbi: {
			supported: true, used: false, entry: 'linux.syscall',
			guest: { artifact: GUEST_ARTIFACT, sha256: '', kind: '' }, marker: '',
		},
		boot: { markers: [], output: '', ms: 0 },
		checks: checks,
		exitCode: 1,
		commands: commands,
		ms: Date.now() - started,
	}, extra, { checks: checks, commands: commands });

	let server = null;
	let child = null;
	let chromiumCommand = null;
	let cdp = null;
	let profileDir = null;
	const pageConsole = [];
	const chromiumLines = [];
	const pageErrors = [];
	let bootMarkers = [];
	let bootMs = 0;
	let transcript = '';
	let kernel = { source: 'wasm', artifact: KERNEL_ARTIFACT, sha256: '', bytes: 0, sources: kernelSources.slice() };
	let linuxAbi = {
		supported: true, used: false, entry: 'linux.syscall',
		guest: { artifact: GUEST_ARTIFACT, sha256: '', kind: '' }, marker: '',
	};

	try {
		/* ---- 0. 先给"这一页跑的是哪个内核"定位：仓库里提交的 c6os.wasm。 -- */
		try {
			const bytes = await deps.fsp.readFile(path.join(root, KERNEL_ARTIFACT));
			kernel = {
				source: 'wasm',
				artifact: KERNEL_ARTIFACT,
				sha256: deps.sha256(bytes),
				bytes: bytes.byteLength,
				sources: kernelSources.slice(),
			};
			addCheck('kernel-artifact', bytes.byteLength > 0 && /^[0-9a-f]{64}$/.test(kernel.sha256),
				KERNEL_ARTIFACT + ' ' + bytes.byteLength + ' B sha256 ' + kernel.sha256);
		} catch (err) {
			addCheck('kernel-artifact', false, KERNEL_ARTIFACT + ': ' + messageOf(err));
			return base({
				reason: 'EKERNEL: the committed wasm kernel is missing: ' + KERNEL_ARTIFACT +
					' (' + messageOf(err) + ')',
			});
		}

		/* ---- 1. chromium：缺了就是 ran:false + ECHROMIUM，不伪造成功。 ----- */
		const chromium = String((typeof process !== 'undefined' && process.env && process.env.CHROMIUM)
			|| '/usr/bin/chromium');
		let chromiumOk = true;
		try {
			await deps.fsp.access(chromium, 0o1);
		} catch {
			chromiumOk = false;
		}
		if (!chromiumOk) {
			addCheck('chromium', false, chromium + ' is not executable');
			return base({
				kernel: kernel,
				reason: 'ECHROMIUM: ' + chromium + ' is not executable (install Chromium or set CHROMIUM)',
			});
		}
		addCheck('chromium', true, chromium);

		/* ---- 2. stage 页面（GitHub Pages 产物；只拷文件，不重编 wasm）。 --- */
		if (!opts.dist) {
			const buildScript = path.join(root, 'tools', 'wasm-browser', 'build-x64-alpine.mjs');
			const stageArgs = [buildScript, '--root', dist, '--quiet'];
			say('staging ' + path.relative(root, dist) + ' (build-x64-alpine.mjs --quiet)');
			const staged = await runCommand(deps.spawn, process.execPath, stageArgs, {
				cwd: root,
				timeoutMs: Math.max(timeoutMs, 300000),
			});
			commands.push({ cmd: process.execPath, args: stageArgs, exitCode: staged.exitCode });
			if (staged.exitCode !== 0) {
				addCheck('page-staged', false, 'exit ' + staged.exitCode + ': ' + lastLines(staged.output, 4));
				return base({
					kernel: kernel,
					reason: 'ESTAGE: build-x64-alpine.mjs exited ' + staged.exitCode + ': ' +
						lastLines(staged.output, 4),
					commands: commands,
				});
			}
			addCheck('page-staged', true, lastLines(staged.output, 1));
		} else {
			say('using the given dist: ' + dist);
			addCheck('page-staged', true, 'reused ' + dist);
		}
		let hasIndex = true;
		try {
			await deps.fsp.access(path.join(dist, 'index.html'), 0o4);
		} catch {
			hasIndex = false;
		}
		if (!hasIndex) {
			return base({
				kernel: kernel,
				reason: 'ESERVE: ' + path.join(dist, 'index.html') + ' is missing; stage the page first',
			});
		}

		/* ---- 3. Pages 语义静态服务器（无 COOP/COEP，隔离靠 coi-sw）。 ----- */
		const servePath = path.join(root, 'tools', 'wasm-browser', 'serve-pages.mjs');
		const serveModule = await import(deps.pathToFileURL(servePath).href);
		server = await serveModule.startPagesServer({ root: dist, prefix: '/', quiet: true });
		say('serving ' + server.url + ' -> ' + dist);

		/* ---- 4. headless Chromium（CDP）。 -------------------------------- */
		profileDir = await deps.fsp.mkdtemp(path.join(deps.os.tmpdir(), 'c6os-arch-browser-'));
		const chromiumArgs = [
			'--headless=new',
			'--no-sandbox',
			'--disable-dev-shm-usage',
			'--remote-debugging-port=0',
			'--user-data-dir=' + profileDir,
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			'--disable-component-update',
			'--disable-sync',
			'--disable-extensions',
			'--mute-audio',
			'--no-proxy-server',
			'--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows',
			'--disable-renderer-backgrounding',
			'--window-size=1400,900',
			'--remote-allow-origins=*',
			'about:blank',
		];
		child = deps.spawn(chromium, chromiumArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
		chromiumCommand = { cmd: chromium, args: chromiumArgs, exitCode: null };
		commands.push(chromiumCommand);
		const collectChromium = (buf) => {
			const line = String(buf).trim();
			if (line) chromiumLines.push(line.slice(0, 400));
		};
		child.stdout.on('data', collectChromium);
		child.stderr.on('data', collectChromium);

		const devtoolsPort = await waitDevToolsPort(deps.fsp, path, profileDir, 20000);
		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			pageConsole.push('[' + (params.type || 'log') + '] ' + (params.args || [])
				.map((a) => (a.value !== undefined ? a.value : a.description || a.type))
				.join(' '));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			pageErrors.push(String((details.exception && details.exception.description)
				|| details.text || 'uncaught exception'));
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		const navigatedAt = Date.now();
		await cdp.send('Page.navigate', { url: server.url });
		say('navigated ' + server.url);
		const deadline = navigatedAt + timeoutMs;

		/* ---- 5. 等这一页真的跑起来：跨源隔离 + 客机 shell 在跑。 --------- */
		/* coi-serviceworker.js 第一次会注册并以 COOP/COEP 重载文档，所以第一
		 * 个 document 的 crossOriginIsolated 必然是 false：必须等到受控文档。 */
		const status = await waitFor(cdp, STATUS_EXPR,
			(s) => !!s && s.crossOriginIsolated === true &&
				(s.stage === 'running' || s.stage === 'exited' ||
					s.state === 'DONE' || s.state === 'FAILED'),
			deadline, 'page boot (cross-origin isolated, guest shell running)');
		if (status.state === 'FAILED') {
			let failedTranscript = '';
			try { failedTranscript = await evalInPage(cdp, TERM_EXPR); } catch { /* gone */ }
			addCheck('page-boot', false, 'state=FAILED ' + JSON.stringify(status.error || status.stage || ''));
			return base({
				kernel: kernel,
				reason: 'EPAGE: the page reported FAILED: ' +
					String((status.error && status.error.message) || status.error ||
						status.stage || 'unknown'),
				boot: { markers: bootMarkers.slice(), output: truncate(failedTranscript), ms: Date.now() - navigatedAt },
			});
		}
		addCheck('page-boot', true,
			'crossOriginIsolated=' + status.crossOriginIsolated +
			' sabAvailable=' + status.sabAvailable +
			' stage=' + status.stage + ' state=' + status.state);

		/* ---- 6. 客机 shell 提示符 → 敲命令 → 等客机自己打印的字节。 ------- */
		/* The guest ash's PS1 is busybox's `\w # ` default, so the prompt line is
		 * `/ # ` (cwd + space + `# `), not a bare `# `.  Match it as "a short line
		 * ending in `# `" instead of pinning the exact cwd. */
		await waitFor(cdp, TERM_EXPR, (t) => /(^|[\r\n])[^\r\n]{0,64}#[ \t]/.test(stripAnsi(t)),
			deadline, 'guest shell prompt');
		bootMarkers.push('# ');
		say('guest shell prompt at ' + (Date.now() - navigatedAt) + ' ms');

		/* 唯一的输入通路：__C6OS.type() 把字节写进 SAB IN ring（和 xterm 敲键
		 * 完全同一条路）。页面没有任何命令执行 API。 */
		try { await evalInPage(cdp, 'window.__C6OS.focus()'); } catch { /* 非必需 */ }
		await evalInPage(cdp, 'window.__C6OS.type(' + JSON.stringify(MARKER_COMMAND + '\r') + ')');
		say('typed `' + MARKER_COMMAND + '`; waiting for `' + MARKER_TEXT + '` out of the guest');
		transcript = await waitFor(cdp, TERM_EXPR,
			(t) => stripAnsi(t).includes(MARKER_TEXT),
			deadline, 'guest output of `' + MARKER_COMMAND + '` (' + MARKER_TEXT + ')');
		bootMarkers.push(MARKER_TEXT);
		bootMs = Date.now() - navigatedAt;

		/* ---- 7. 收证据：页面读数 + 产物摘要。 ----------------------------- */
		const finalStatus = await evalInPage(cdp, 'window.__C6OS.status()');
		const bootSource = await evalInPage(cdp, 'window.__C6OS.bootSource()');
		const apiKeys = await evalInPage(cdp, 'JSON.stringify(Object.keys(window.__C6OS))');
		transcript = await evalInPage(cdp, TERM_EXPR);
		const meta = (finalStatus && finalStatus.meta) || {};
		const guestModule = meta.guest || null;
		const imageFormat = String((meta.image && meta.image.format) || '');
		let guestSha = '';
		try {
			guestSha = deps.sha256(await deps.fsp.readFile(path.join(root, GUEST_ARTIFACT)));
		} catch {
			guestSha = '';
		}
		linuxAbi = {
			supported: true,
			used: bootMarkers.includes(MARKER_TEXT),
			entry: 'linux.syscall',
			guest: { artifact: GUEST_ARTIFACT, sha256: guestSha, kind: imageFormat },
			marker: bootMarkers.includes(MARKER_TEXT) ? MARKER_TEXT : '',
		};

		const counters = {
			readCalls: Number(finalStatus && finalStatus.readCalls) || 0,
			c6WriteCalls: Number(finalStatus && finalStatus.c6WriteCalls) || 0,
			c6WriteBytes: Number(finalStatus && finalStatus.c6WriteBytes) || 0,
			guestInBytes: Number(finalStatus && finalStatus.guestInBytes) || 0,
			ttyEchoBytes: Number(finalStatus && finalStatus.ttyEchoBytes) || 0,
		};
		addCheck('guest-marker', true,
			'the guest ash evaluated `' + MARKER_COMMAND + '` -> ' + JSON.stringify(MARKER_TEXT));
		addCheck('linux-abi-used',
			counters.c6WriteCalls > 0 && counters.c6WriteBytes > 0 &&
				counters.readCalls > 0 && counters.guestInBytes > 0,
			JSON.stringify(counters));
		addCheck('guest-from-image',
			!!guestModule && guestModule.source === 'firmware' &&
				guestModule.path === '/bin/busybox' &&
				/^[0-9a-f]{64}$/.test(String(guestModule.sha256)) &&
				Number(guestModule.bytes) > 100000,
			guestModule
				? guestModule.path + ' ' + guestModule.bytes + ' B module sha256 ' +
					String(guestModule.sha256).slice(0, 16) + '… (elf ' +
					String(guestModule.elfSha256).slice(0, 16) + '…)'
				: 'no meta.guest in status()');
		let keys = [];
		try { keys = JSON.parse(apiKeys); } catch { keys = []; }
		addCheck('page-exposes-no-exec-api',
			FORBIDDEN_API.every((name) => !keys.includes(name)),
			'top-level __C6OS keys: ' + keys.join(', '));
		addCheck('no-page-errors', pageErrors.length === 0,
			pageErrors.slice(0, 3).join(' | ') || 'no uncaught page exceptions');
		/* 页面默认 debug:false：宿主日志不得漏进 console 或 xterm。 */
		addCheck('host-log-silent',
			!pageConsole.some((line) => /\[c6os-page\]|\[\[?worker\]?\]|\[x4d\]/.test(line)),
			pageConsole.length + ' page console line(s), none from the c6os host');

		const ok = checks.every((c) => c.ok === true) && linuxAbi.used === true;
		return base({
			ran: true,
			ok: ok,
			kernel: kernel,
			linuxAbi: linuxAbi,
			boot: { markers: bootMarkers.slice(), output: truncate(transcript), ms: bootMs },
			/* 页面自己报告的镜像/客机来源（与上面的产物摘要互证）。 */
			source: bootSource
				? {
					firmware: bootSource.firmware ? bootSource.firmware.kind || '' : '',
					firmwareName: bootSource.firmware ? String(bootSource.firmware.name || '') : '',
					firmwareUrl: bootSource.firmware ? String(bootSource.firmware.url || '') : '',
					guestKind: bootSource.guest ? String(bootSource.guest.kind || '') : '',
					imageRef: String((meta.image && meta.image.imageRef) || ''),
				}
				: null,
			exitCode: ok ? 0 : 1,
			reason: ok ? undefined : 'ESOFT: the guest ran but a documented check failed',
			ms: Date.now() - started,
		});
	} catch (err) {
		const message = messageOf(err);
		const timedOut = /^timeout waiting for /.test(message);
		/* Keep the page's own transcript even on failure: "the prompt never
		 * came back" is only actionable next to the bytes that did. */
		if (cdp) {
			try { transcript = await evalInPage(cdp, TERM_EXPR); } catch { /* page gone */ }
		}
		return base({
			ran: bootMarkers.length > 0,
			ok: false,
			kernel: kernel,
			linuxAbi: linuxAbi,
			reason: (timedOut ? 'ETIMEOUT: ' : 'EPAGE: ') + message,
			boot: { markers: bootMarkers.slice(), output: truncate(transcript), ms: bootMs },
			ms: Date.now() - started,
		});
	} finally {
		if (cdp) cdp.close();
		if (child) {
			try { child.kill('SIGKILL'); } catch { /* already gone */ }
			await waitExit(child, 2000);
		}
		if (chromiumCommand) chromiumCommand.exitCode = child ? child.exitCode : null;
		if (server) {
			try { await server.close(); } catch { /* already closed */ }
		}
		if (profileDir) {
			try { await deps.fsp.rm(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	}
}

/* ---- CLI（只在直接 `node <this file> …` 时生效） ------------------------ */
/* 放在函数里是刻意的：模块体里不出现顶层 process 引用，页面 Worker import
 * 本文件时这个守卫返回 false，不会碰 process（浏览器里没有）。 */
function isCli() {
	try {
		if (typeof process === 'undefined' || !process.argv || !process.argv[1]) return false;
		return import.meta.url === new URL('file://' + process.argv[1]).href;
	} catch {
		return false;
	}
}

async function runCli() {
	const args = process.argv.slice(2);
	const wantJson = args.includes('--json');
	const wantRun = args.includes('--run');
	const wantPlan = args.includes('--plan');
	const out = (value) => {
		process.stdout.write(JSON.stringify(value, null, 2) + '\n');
	};
	if (wantRun) {
		const evidence = await run({
			dist: optionValue(args, '--dist'),
			root: optionValue(args, '--root'),
			timeoutMs: Number(optionValue(args, '--timeout')) || undefined,
			quiet: args.includes('--quiet'),
		});
		out(evidence);
		if (!evidence.ok) process.exitCode = 1;
		return;
	}
	if (wantPlan) {
		out(plan({ root: optionValue(args, '--root'), dist: optionValue(args, '--dist') }));
		return;
	}
	/* 默认（--describe / 任意参数）：描述符。 */
	out(describe());
}

function optionValue(args, name) {
	const index = args.indexOf(name);
	if (index < 0 || index + 1 >= args.length) return undefined;
	return args[index + 1];
}

/* 用法：
 *   node web/x64-alpine/web/c6os-arch-browser.mjs --describe
 *   node web/x64-alpine/web/c6os-arch-browser.mjs --plan
 *   node web/x64-alpine/web/c6os-arch-browser.mjs --run --json [--dist DIR] [--timeout MS]
 */
if (isCli()) {
	runCli().catch((err) => {
		console.error('[c6os-arch-browser] ' + messageOf(err));
		process.exitCode = 1;
	});
}