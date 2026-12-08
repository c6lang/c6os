/* SPDX-License-Identifier: MIT */
/**
 * esp32s3.test.mjs —— tools/c6os-arch/c6os-arch-esp32s3.mjs 的 node:test 套件
 *
 * 边界（重要）：
 *   - 这里**绝不烧写真板**：不调用 run({flash:true})，不执行 esptool write-flash，
 *     不运行 tools/flash-s3.sh，不写 /dev/ttyACM0，也不读串口。烧板是显式人工动作
 *     （`--run=flash`），不在 hermetic 测试里做；最后一条测试会读本文件源码，
 *     把这条承诺变成断言（没有 child_process、没有 run + flash 真值、没有 sudo -n 真命令）。
 *     串口证据只通过 collectSerial({capture}) 的假 runner 喂文本验证（不开端口、不起进程）。
 *   - 烧写计划本身照样断言：直连 `sudo -n esptool … --before default_reset
 *     --after hard-reset write-flash 0x0 build/s3/c6os.bin`（esptool 自己进下载
 *     模式，不依赖人按住 BOOT），回退脚本只作为 plan 的 fallback 字段出现。
 *   - 构建路径是真跑的：run({flash:false}) 会执行 `make s3`（600 s 上限）。
 *     当前树若仍处于已知基线红（port/s3/wifi_glue.c 诊断变量声明在
 *     #ifdef S3_WITH_WIFI 内、使用点在 guard 外 → undeclared；并行 worker 修复中），
 *     测试只断言模块**如实**返回 `EBUILD: …`，不拿旧产物冒充成功。
 *   - 描述符/计划的断言只依赖仓库文件与 fs 元数据，board 探测失败也不抛。
 *
 * 跑：node --test tools/c6os-arch/esp32s3.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as arch from './c6os-arch-esp32s3.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CONTRACT_URL = new URL('../../web/x64-alpine/web/c6os-arch-contract.mjs', import.meta.url);
const CONTRACT_PATH = fileURLToPath(CONTRACT_URL);

test('describe() 符合契约 v1（契约模块未落地时 skip）', async (t) => {
	if (!fs.existsSync(CONTRACT_PATH)) {
		t.skip('web/x64-alpine/web/c6os-arch-contract.mjs 尚未落地（并行 worker 负责），仅跑本地断言');
		return;
	}
	const contractModule = await import(CONTRACT_URL.href);
	const report = contractModule.conform(arch);
	assert.equal(report.ok, true, `conform 报告问题: ${JSON.stringify(report.problems)}`);
	assert.doesNotThrow(() => contractModule.assertArch(arch));
});

test('describe() 描述符：id/kind/runtime/entry + portLayer/kernelSources 都真实存在', () => {
	const d = arch.describe();
	assert.equal(d.id, 'c6os-arch-esp32s3');
	assert.equal(d.contract, 1);
	assert.equal(d.kind, 'native');
	assert.equal(d.runtime, 'xtensa-esp32s3');
	assert.equal(d.entry, 'port/s3/start.S:_start');

	// portLayer：S3 构建真正参与的 port/s3 源/链接脚本/头文件，必须都在磁盘上。
	assert.ok(Array.isArray(d.portLayer) && d.portLayer.length >= 10, 'portLayer 太少，推导可能失效');
	for (const rel of d.portLayer) {
		assert.match(rel, /^port\/s3\//, `portLayer 路径必须在 port/s3/ 下: ${rel}`);
		assert.ok(fs.existsSync(path.join(ROOT, rel)), `portLayer 文件不存在: ${rel}`);
	}
	assert.ok(d.portLayer.includes('port/s3/start.S'), 'portLayer 应包含启动入口 start.S');
	assert.ok(d.portLayer.includes('port/s3/link.ld'), 'portLayer 应包含链接脚本 link.ld');

	// kernelSources：S3_C6 展开后的 kernel/*.c6，全部存在；S3_SKIP_C6 的 heap.c6 不在其中。
	assert.ok(Array.isArray(d.kernelSources) && d.kernelSources.length > 0);
	for (const rel of d.kernelSources) {
		assert.match(rel, /^kernel\/.+\.c6$/, `kernelSources 必须是 kernel/*.c6: ${rel}`);
		assert.ok(fs.existsSync(path.join(ROOT, rel)), `kernelSources 文件不存在: ${rel}`);
	}
	assert.ok(d.kernelSources.includes('kernel/os.c6'));
	assert.ok(d.kernelSources.includes('kernel/task.c6'));
	assert.ok(!d.kernelSources.includes('kernel/heap.c6'), 'heap.c6 在 S3_SKIP_C6 里，不应编进 S3 镜像');

	// capabilities：全 boolean；S3 默认构建没有 VFS/NET（Makefile C6OS_VFS=0/C6OS_NET=0）。
	for (const [name, value] of Object.entries(d.capabilities)) {
		assert.equal(typeof value, 'boolean', `capabilities.${name} 必须是 boolean`);
	}
	assert.equal(d.capabilities.tty, true);
	assert.equal(d.capabilities.clock, true);
	assert.equal(d.capabilities.process, true);
	assert.equal(d.capabilities.build, true);
	assert.equal(d.capabilities.fs, false);
	assert.equal(d.capabilities.net, false);
	assert.equal(d.capabilities.cache, false);

	assert.deepEqual(d.requires.tools, ['make', 'esptool', 'python3']);
	assert.deepEqual(d.requires.artifacts, ['build/s3/c6os.bin']);
});

test('linuxAbi：FLAT 入口已支持（s3_linux_syscall），用户态客机是 M2；used 只认串口证据', () => {
	const abi = arch.describe().linuxAbi;
	// 范围 C（用户裁定）：只做 ABI 入口 —— supported 是真的，不是门禁假开。
	assert.equal(abi.supported, true);
	assert.equal(abi.entry, 's3_linux_syscall', '入口是 port/s3/linux_abi.c 的 s3_linux_syscall');
	assert.equal(abi.guest, null, '还没有用户态客机（M2），guest 必须是 null');
	assert.equal(abi.mode, 'flat', 'S3 无 MMU，只能 FLAT');
	assert.match(abi.reason, /FLAT/, '理由要写清 S3 只能走 FLAT（USER|IRQ_USER，无 MMU 隔离）');
	assert.match(abi.reason, /CAPS_S3/, '理由要写清 S3 的能力位');
	assert.match(abi.reason, /C6OS_LINUX_ABI_FLAT/, '理由要提构建期的 C6OS_LINUX_ABI_FLAT=1');
	assert.match(abi.reason, /M2/, '理由要写清用户态客机（Xtensa syscall 陷入帧 + PS.UM）是 M2');
	assert.match(abi.reason, /x86_64/, '理由要写清 c6os-linux-abi 规范是 x86_64，客机要重编译到 Xtensa');
	assert.ok(!/硬拒/.test(abi.reason), `理由不能再声称 Makefile 解析期硬拒 s3+LINUX_ABI：${abi.reason}`);
	// 也不能再声称“端口没实现/构不出镜像”——入口已经在真板上证明过了。
	assert.ok(
		!/personality|port\/s3\/linux\.c|构不出|无法构建/.test(abi.reason),
		`理由要如实写入口已证明，缺的只是用户态：${abi.reason}`,
	);
	// describe() 的 linuxAbi 形状是契约：恰好五个字段（mode 是 FLAT 模式标记）。
	assert.deepEqual(Object.keys(abi).sort(), ['entry', 'guest', 'mode', 'reason', 'supported']);

	// used 绝不能凭空为真：只有串口真的打了 linux-abi 证据才算用过。
	assert.equal(arch.linuxAbiEvidence().supported, true);
	assert.equal(arch.linuxAbiEvidence().used, false, '没读串口时 used 必须是 false');
	assert.equal(arch.linuxAbiEvidence(['c6os s3 boot', 'c6os: alive']).used, false, '默认镜像不算用过 linux-abi');
	assert.equal(arch.linuxAbiEvidence(['hello from s3 user']).used, true);
	assert.equal(arch.linuxAbiEvidence(['c6os s3 linux-abi: PASS']).used, true);
	// evidence 的形状和 descriptor 一致：entry/mode 在，guest 仍是 null，reason 同一句。
	const ev = arch.linuxAbiEvidence(['c6os s3 boot', 'c6os s3 linux-abi: PASS']);
	assert.equal(ev.entry, 's3_linux_syscall');
	assert.equal(ev.mode, 'flat');
	assert.equal(ev.guest, null);
	assert.equal(ev.reason, abi.reason);
});

test('plan()：make s3 + chkimg，不烧板时没有板子阻塞', () => {
	const p = arch.plan();
	assert.equal(p.arch, 'c6os-arch-esp32s3');
	const build = p.steps.find((step) => step.name === 'build');
	assert.ok(build, 'plan() 必须有 build 步骤');
	assert.equal(build.cmd, 'make');
	assert.deepEqual(build.args, ['s3']);
	assert.equal(build.cwd, ROOT);

	const verify = p.steps.find((step) => step.name === 'verify-image');
	assert.ok(verify, 'plan() 必须有 verify-image 步骤');
	assert.equal(verify.cmd, 'python3');
	assert.deepEqual(verify.args, ['tools/chkimg.py', 'build/s3/c6os.elf', 'build/s3/c6os.bin', '0x0']);

	assert.ok(p.artifacts.some((a) => a.path === 'build/s3/c6os.bin' && a.minBytes > 0));
	assert.ok(!p.blockers.some((b) => b.code === 'ENODEV'), '不烧板不应有 ENODEV 阻塞');
	assert.ok(!p.steps.some((step) => step.name === 'flash'), '不烧板不应有 flash 步骤');
});

test('plan({flash:true})：烧写 = 直连 esptool（自动下载模式）+ 串口步骤；缺板/缺工具给阻塞', () => {
	const p = arch.plan({ flash: true });
	const flash = p.steps.find((step) => step.name === 'flash');
	assert.ok(flash, 'plan({flash:true}) 必须有 flash 步骤');

	// (a) 计划里的命令必须是直连 esptool：`--before default_reset` 由 esptool 自己
	//     拉 DTR/RTS 把板子压进下载模式（板上跑着 panic 循环镜像时也能重烧，
	//     不需要人按住 BOOT），`--after hard-reset` 让镜像烧完立刻跑，写入偏移 0x0。
	assert.equal(flash.cmd, 'sudo');
	assert.deepEqual(flash.args, arch.esptoolFlashArgs({ port: '/dev/ttyACM0', bin: 'build/s3/c6os.bin' }));
	assert.deepEqual(
		flash.args,
		[
			'-n',
			'esptool',
			'--chip',
			'esp32s3',
			'--port',
			'/dev/ttyACM0',
			'--before',
			'default_reset',
			'--after',
			'hard-reset',
			'write-flash',
			'0x0',
			'build/s3/c6os.bin',
		],
		'烧写计划必须逐字是直连 esptool 的 default_reset 写 0x0',
	);
	assert.equal(flash.args[flash.args.indexOf('--before') + 1], 'default_reset');
	assert.equal(flash.args[flash.args.indexOf('--after') + 1], 'hard-reset');
	assert.equal(flash.args[flash.args.indexOf('--chip') + 1], 'esp32s3');
	assert.equal(flash.args[flash.args.indexOf('write-flash') + 1], '0x0');

	// 幂等：不擦除、只写一个偏移、只写这一个镜像（min.bin 不能混进来）。
	assert.ok(!flash.args.some((arg) => /erase/i.test(arg)), '绝不能计划 erase-flash');
	assert.equal(flash.args.filter((arg) => /^0x[0-9a-f]+$/i.test(arg)).length, 1, '只能写 0x0 一个偏移');
	assert.deepEqual(flash.args.filter((arg) => arg.endsWith('.bin')), ['build/s3/c6os.bin']);

	// 回退只能是既有脚本、同一镜像同一端口；run() 只在直连不能 sync 时才启用它。
	assert.equal(flash.fallback.cmd, 'tools/flash-s3.sh');
	assert.deepEqual(flash.fallback.args, ['build/s3/c6os.bin']);
	assert.equal(flash.fallback.env.PORT, '/dev/ttyACM0');

	// (b) flash 是 board-dependent 步骤：计划命令带着探测到的端口，换端口就换命令。
	const custom = arch.plan({ flash: true, port: '/dev/c6os-no-such-port' });
	const customFlash = custom.steps.find((step) => step.name === 'flash');
	assert.ok(customFlash.args.includes('/dev/c6os-no-such-port'), '计划命令必须带实际端口（board-dependent）');
	assert.ok(!customFlash.args.includes('/dev/ttyACM0'), '不能把默认端口写死在计划里');
	assert.ok(custom.blockers.some((b) => b.code === 'ENODEV'), '不存在的串口必须 ENODEV');

	assert.ok(p.steps.some((step) => step.name === 'serial'), 'plan({flash:true}) 必须有串口读取步骤');
	const serialStep = p.steps.find((step) => step.name === 'serial');
	assert.deepEqual(serialStep.args.slice(-2), ['--time', '15'], '默认读 15 s（SERIAL_MS_DEFAULT）');

	// 本机 /dev/ttyACM0 在：不应报 ENODEV；不在：plan 必须报 ENODEV（而不是假装能烧）。
	const present = fs.existsSync('/dev/ttyACM0');
	assert.equal(p.blockers.some((b) => b.code === 'ENODEV'), !present);

	// cli.mjs 的 `-- --flash` 解析成字符串 'true'，模块必须认这个形状（否则
	// `cli run c6os-arch-esp32s3 -- --flash` 会静默不烧板）。
	const fromCli = arch.plan({ flash: 'true' });
	assert.ok(fromCli.steps.some((step) => step.name === 'flash'), "flash:'true' 必须等价于 flash:true");
	const noBuild = arch.plan({ build: 'false' });
	assert.ok(!noBuild.steps.some((step) => step.name === 'build'), "build:'false' 必须等价于 build:false");
});

test('esptoolFlashArgs()：永远是 default_reset → hard-reset 写 0x0 同一镜像', () => {
	const args = arch.esptoolFlashArgs({ port: '/dev/ttyACM1', bin: 'build/s3/c6os.bin' });
	assert.deepEqual(args.slice(0, 8), ['-n', 'esptool', '--chip', 'esp32s3', '--port', '/dev/ttyACM1', '--before', 'default_reset']);
	assert.deepEqual(args.slice(-5), ['--after', 'hard-reset', 'write-flash', '0x0', 'build/s3/c6os.bin']);
	// 幂等常量：超时/串口时长有明确上限，不会挂死。
	assert.equal(arch.FLASH_TIMEOUT_MS, 120000);
	assert.equal(arch.SERIAL_MS_DEFAULT, 15000);
	assert.equal(arch.EVIDENCE_LIMIT, 8192);
});

test('collectSerial()：linux-abi 镜像的串口文本（hello from s3 user + PASS）被如实记成 marker', async () => {
	// BOOT_MARKERS 的顺序是契约：boot banner 在前，linux-abi 的两条证据在后。
	assert.deepEqual(arch.BOOT_MARKERS, [
		'c6os s3 boot',
		'c6os: alive',
		'hello from s3 user',
		'c6os s3 linux-abi: PASS',
	]);

	// 假 runner：不开端口、不起进程，只按 serial.py 的形状回调 onData 并返回 stdout。
	const body = [
		'c6os s3 boot',
		'c6os s3 linux-abi: running',
		'hello from s3 user',
		'c6os s3 linux-abi: PASS',
	].join('\n') + '\n';
	let killed = false;
	const calls = [];
	const fakeCapture = async (request) => {
		calls.push(request);
		request.onData?.(Buffer.from(body), { kill: () => { killed = true; } });
		return {
			cmd: request.cmd,
			args: request.args,
			code: 0,
			signal: null,
			stdout: body + `[bytes=${Buffer.byteLength(body)}]`,
			stderr: '',
			timedOut: false,
			ms: 3,
			error: null,
			child: null,
		};
	};

	const commands = [];
	const serial = await arch.collectSerial({
		resolvedRoot: ROOT,
		port: '/dev/c6os-fake-serial',
		serialMs: 2000,
		commands,
		capture: fakeCapture,
	});

	// 两条新 marker 都必须在，顺序按 BOOT_MARKERS（默认镜像的两条没出现就不列）。
	assert.deepEqual(serial.markers, ['c6os s3 boot', 'hello from s3 user', 'c6os s3 linux-abi: PASS']);
	assert.ok(serial.markers.includes('hello from s3 user'));
	assert.ok(serial.markers.includes('c6os s3 linux-abi: PASS'));
	// linux-abi 镜像没有 `c6os: alive`（那是默认镜像的内核入口），所以 3/4：
	// ran 只看“至少一条”，但提前收工要求全部到齐 → 这里不该 kill。
	assert.equal(killed, false, '只到 3/4 条 marker 时不该提前收工（还有 c6os: alive 没出现）');
	// 字节如实：有 [bytes=N] 尾巴时 bytesExact=true，output 是完整文本。
	assert.equal(serial.bytes, Buffer.byteLength(body));
	assert.equal(serial.bytesExact, true);
	assert.match(serial.output, /hello from s3 user/);
	assert.match(serial.output, /c6os s3 linux-abi: PASS/);
	assert.equal(serial.panic, '');
	// 端口只在计划/记录里出现，假 runner 收到的是同一条 serial.py 命令。
	// 不存在的端口不可读写 → 走 `sudo -n python3 …`；存在时直接 `python3 …`。
	assert.equal(calls.length, 1);
	assert.ok(['python3', 'sudo'].includes(calls[0].cmd), `意外命令: ${calls[0].cmd}`);
	const serialArgs = calls[0].cmd === 'sudo' ? calls[0].args.slice(2) : calls[0].args;
	assert.deepEqual(serialArgs.slice(0, 2), ['tools/serial.py', '--port']);
	assert.ok(serialArgs.includes('/dev/c6os-fake-serial'));
	assert.equal(commands.length, 1);
	assert.equal(commands[0].via, 'serial');

	// 四条全到齐（默认镜像 + linux-abi 证据混在一起）→ 立刻 kill，不空等。
	let killedAll = false;
	await arch.collectSerial({
		resolvedRoot: ROOT,
		port: '/dev/c6os-fake-serial',
		serialMs: 2000,
		capture: async (request) => {
			request.onData?.(Buffer.from([...arch.BOOT_MARKERS].join('\n') + '\n'), {
				kill: () => { killedAll = true; },
			});
			return { cmd: request.cmd, args: request.args, code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ms: 1, error: null, child: null };
		},
	});
	assert.equal(killedAll, true, '全体 marker 到齐应立刻结束读取');
});

test('(c) 本测试文件绝不打真板：无 child_process、无 run + flash 真值、无 sudo -n 真命令', () => {
	// 这条测试读自己的源码：hermetic 的承诺由代码本身保证，而不是靠注释。
	const selfPath = fileURLToPath(new URL('./esp32s3.test.mjs', import.meta.url));
	const source = fs.readFileSync(selfPath, 'utf8');
	const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
	const imports = [...code.matchAll(/^import[ \t].*$/gm)].map((m) => m[0]).join('\n');
	assert.ok(!/child_process/.test(imports), 'hermetic 测试不许 import child_process（那才能起真烧写进程）');
	assert.ok(!/\bspawn\s*\(|\bexecFile\s*\(|\bexecSync\s*\(/.test(code), 'hermetic 测试不许自己起进程');
	assert.ok(!/\brun\s*\(\s*\{[^}]*\bflash\s*:\s*(true|'true'|1)/.test(code), '测试不许走烧板分支（run + flash 真值那会写 flash）');
	assert.ok(/\bflash\s*:\s*false/.test(code), '这里唯一允许的 run() 必须是 flash:false');
	// 唯一允许出现的烧写字符串是“计划里的参数”（plan/常量断言），不带 sudo 前缀。
	assert.ok(!/sudo['"]?\s*,\s*['"]-n/.test(code), '测试不许拼 sudo -n 真命令');
});

test('board()：本机真板探测；不存在的端口不抛异常', () => {
	const b = arch.board();
	assert.equal(b.port, '/dev/ttyACM0');
	assert.equal(b.path, '/dev/ttyACM0');
	assert.equal(b.present, fs.existsSync('/dev/ttyACM0'));
	assert.equal(typeof b.read, 'boolean');
	assert.equal(typeof b.write, 'boolean');

	const missing = arch.board({ port: '/dev/c6os-definitely-missing' });
	assert.equal(missing.present, false);
	assert.equal(missing.read, false);
	assert.equal(missing.write, false);
	assert.equal(missing.port, '/dev/c6os-definitely-missing');
});

test('run({flash:false})：真跑 make s3 + 校验；不烧板（flash:true 不在测试里）', { timeout: 660000 }, async () => {
	const ev = await arch.run({ flash: false, timeoutMs: 600000, quiet: true });
	assert.equal(ev.arch, 'c6os-arch-esp32s3');
	assert.equal(ev.contract, 1);
	assert.equal(ev.linuxAbi.supported, true, 'FLAT 入口已支持（范围 C：只做 ABI 入口）');
	assert.equal(ev.linuxAbi.used, false, '没烧板/没读串口，used 不能凭空为真（默认镜像就是没用过）');
	assert.equal(ev.linuxAbi.entry, 's3_linux_syscall');
	assert.equal(ev.linuxAbi.mode, 'flat');
	assert.equal(ev.linuxAbi.guest, null);
	assert.match(ev.linuxAbi.reason, /FLAT/);
	assert.match(ev.linuxAbi.reason, /M2/);
	assert.ok(ev.commands.some((c) => c.cmd === 'make' && c.args[0] === 's3'), 'commands 应记录 make s3');
	// 不烧板：绝不出现 flash 命令，串口也不该被打开。
	assert.ok(!ev.commands.some((c) => String(c.cmd).includes('flash-s3.sh')), 'flash:false 不许调用烧写脚本');

	const build = ev.checks.find((c) => c.name === 'build');
	assert.ok(build, 'run() 必须记录 build check');

	if (!build.ok) {
		// 已知基线红（port/s3/wifi_glue.c 诊断变量 undeclared，并行 worker 修复中）：
		// 只要求如实报 EBUILD，不要求镜像断言；测试不能 hang（run 自带 timeout）。
		assert.equal(ev.ran, false);
		assert.equal(ev.ok, false);
		assert.match(ev.reason, /^EBUILD/, `构建失败必须如实给 EBUILD：${ev.reason}`);
		return;
	}

	// 基线修复已落地：构建绿，但 flash:false 是诚实的“未烧板”结果。
	assert.equal(ev.ran, false);
	assert.equal(ev.ok, false);
	assert.match(ev.reason, /^needs --flash/);
	const image = ev.checks.find((c) => c.name === 'image');
	assert.ok(image, 'run() 必须记录 image check');
	assert.equal(image.ok, true);
	assert.ok(ev.kernel.bytes > arch.MIN_IMAGE_BYTES, `镜像应大于 ${arch.MIN_IMAGE_BYTES} B，实际 ${ev.kernel.bytes}`);
	assert.match(ev.kernel.sha256, /^[0-9a-f]{64}$/);
	assert.equal(ev.kernel.source, 'firmware');
	assert.equal(ev.kernel.artifact, 'build/s3/c6os.bin');
	assert.deepEqual(ev.kernel.sources, arch.describe().kernelSources);
	assert.deepEqual(ev.boot, { markers: [], output: '', ms: 0, bytes: 0, bytesExact: true, stderr: '' });
	// 不烧板路径也不许出现烧写/串口命令（via 标签是 run() 自己打的）。
	assert.ok(!ev.commands.some((c) => c.via === 'esptool' || c.via === 'serial'), 'flash:false 不许烧写/读串口');
	assert.ok(!ev.commands.some((c) => c.via === 'tools/flash-s3.sh'), 'flash:false 不许走回退脚本');
	assert.equal(ev.flash, undefined, 'flash:false 不应有 flash 证据');
});