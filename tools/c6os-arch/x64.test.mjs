/* SPDX-License-Identifier: MIT */
/*
 * x64.test.mjs — tests for the native x86-64 end (tools/c6os-arch/
 * c6os-arch-x64.mjs, docs/c6os-arch.md §3/§4.3).
 *
 * Two kinds of test here, deliberately:
 *   - the descriptor/plan tests are cheap and pure: they read the Makefile and
 *     the tree, and they check what the module claims (every port file exists,
 *     every kernel source exists, the plan really names `make x86-*` + qemu);
 *   - the run tests really build a boot disk and boot it under
 *     qemu-system-x86_64, then assert on bytes the kernel printed to the serial
 *     port. They are the point of this end: a green suite that never booted
 *     anything would be worthless (§3.4).
 *
 * The default mode (alpine: 25 kernel sources AND linux ABI in use) is pinned
 * by a cheap test as well — it checks `DEFAULT_MODE`, `notes.defaultMode`, the
 * 25-source list and run()'s default through the missing-qemu path, so it
 * proves the default without booting 25 s of Alpine.
 *
 * The `user` mode is conditioned on the parallel Makefile fix: while the
 * `ifeq ($(X86S_NAME),user)` object list lacks `$(X86S_DIR)/obj/ptrace.o`,
 * `make x86-user` cannot link (sys.o/sig.o reference lx_ptrace), so that test
 * skips with the plan's blocker instead of failing. The check reads the
 * Makefile itself (independent of the module's own parser) so it stays
 * meaningful both before and after the fix lands.
 *
 * Run: node --test tools/c6os-arch/x64.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const MODULE = path.join(HERE, 'c6os-arch-x64.mjs');
const CONTRACT = path.join(REPO, 'web', 'x64-alpine', 'web', 'c6os-arch-contract.mjs');
const MAKEFILE = path.join(REPO, 'Makefile');

const M = await import(pathToFileURL(MODULE).href);
const contract = fs.existsSync(CONTRACT) ? await import(pathToFileURL(CONTRACT).href) : null;

const QEMU = M.resolveTool('qemu-system-x86_64');
const CAPABILITIES = ['tty', 'fs', 'net', 'cache', 'clock', 'process', 'build'];

/**
 * The `ifeq ($(X86S_NAME),user)` block of the Makefile, read here on purpose
 * with a parser of its own (not the module's): the test must not be able to
 * agree with a broken module.
 */
function userObjectBlock() {
	const lines = fs.readFileSync(MAKEFILE, 'utf8').split('\n');
	const from = lines.findIndex((line) => /^ifeq \(\$\(X86S_NAME\),user\)\s*$/.test(line));
	if (from < 0) return null;
	const out = [];
	for (let i = from; i < lines.length; i++) {
		out.push(lines[i]);
		if (i > from && /^endif\b/.test(lines[i])) break;
	}
	return out.join('\n');
}

test('describe() conforms to arch contract v1', (t) => {
	if (!contract) {
		t.skip('web/x64-alpine/web/c6os-arch-contract.mjs 还没落地（并行单元），describe() 按 §3.2 的 API 编码');
		return;
	}
	const result = contract.conform(M);
	assert.deepEqual(result.problems, []);
	assert.equal(result.ok, true);
	assert.equal(result.id, 'c6os-arch-x64');
	assert.equal(M.contract, 1);
	assert.equal(M.id, 'c6os-arch-x64');
	assert.doesNotThrow(() => contract.assertArch(M));

	const desc = M.describe();
	assert.equal(desc.kind, 'native');
	assert.equal(desc.runtime, 'x86_64-elf');
	assert.equal(desc.linuxAbi.supported, true);
	assert.equal(desc.linuxAbi.entry, 'int 0x80');
	assert.equal(desc.linuxAbi.guest, 'alpine-busybox');
	assert.equal(desc.linuxAbi.reason, '');
	assert.deepEqual(M.modes().map((mode) => mode.id), ['sched', 'user', 'alpine']);
	for (const mode of M.modes()) {
		assert.equal(typeof mode.description, 'string');
		assert.ok(mode.description.length > 10, `mode ${mode.id} needs a one-line description`);
	}
});

test('portLayer / kernelSources / requires.artifacts all exist on disk', () => {
	const desc = M.describe();
	assert.ok(desc.portLayer.length >= 4, 'portLayer 至少要覆盖 boot16/stage1/stage2 + 链接脚本');
	for (const rel of desc.portLayer) {
		assert.ok(rel.startsWith('port/x86_64/'), `portLayer entry outside port/x86_64: ${rel}`);
		assert.ok(fs.existsSync(path.join(REPO, rel)), `portLayer file is missing: ${rel}`);
	}
	// The three-stage boot chain must be named, not just any port files.
	for (const rel of ['port/x86_64/boot16.S', 'port/x86_64/stage1.S', 'port/x86_64/stage2.S']) {
		assert.ok(desc.portLayer.includes(rel), `boot chain file missing from portLayer: ${rel}`);
	}

	assert.ok(desc.kernelSources.length > 0, 'kernelSources 不能为空：x64 从源码编同一批 kernel/*.c6');
	for (const rel of desc.kernelSources) {
		assert.ok(rel.startsWith('kernel/'), `kernelSources entry not under kernel/: ${rel}`);
		assert.ok(rel.endsWith('.c6'), `kernelSources entry is not a .c6 source: ${rel}`);
		assert.ok(fs.existsSync(path.join(REPO, rel)), `kernel source is missing: ${rel}`);
	}
	// Descriptor 的 kernelSources = 本端各模式的并集，alpine 是超集：内核核心 6
	// + VFS 7 + NET 12 = 25。跨端复用表（docs §5）拿它做交集，缺了核心就会得出
	// “x64 不编 kernel/tick.c6”这种假结论（四端交集变空）。
	assert.equal(desc.kernelSources.length, 25, `本端并集应是 25（实际 ${desc.kernelSources.length}）`);
	for (const rel of [
		'kernel/task.c6',
		'kernel/tick.c6',
		'kernel/timer.c6',
		'kernel/vfs.c6',
		'kernel/net/tcp.c6',
	]) {
		assert.ok(desc.kernelSources.includes(rel), `并集必须含 ${rel}`);
	}
	// 各模式的真实清单分开写清：alpine 也是 25（基础 X86S_C6 的核心 6 一定在，
	// 再叠加 VFS/NET），sched 只有核心 6，user 一个都不编。
	assert.equal(desc.kernelSourcesByMode.alpine.length, 25, 'alpine 单次运行编 25 个 kernel/*.c6');
	assert.ok(desc.kernelSourcesByMode.alpine.includes('kernel/tick.c6'), 'ISO 链接内核核心（基础 X86S_C6）');
	assert.equal(desc.kernelSourcesByMode.sched.length, 6);
	assert.ok(desc.kernelSourcesByMode.sched.includes('kernel/task.c6'), 'sched 模式必须编 kernel/task.c6');
	assert.ok(desc.kernelSourcesByMode.sched.includes('kernel/tick.c6'), 'sched 模式必须编 kernel/tick.c6');
	assert.deepEqual(desc.kernelSourcesByMode.user, [], 'user 模式（X86S_C6 := $(X86S_MAIN)）不编 kernel/*.c6');
	assert.deepEqual(
		desc.kernelSources,
		[...new Set([...desc.kernelSourcesByMode.sched, ...desc.kernelSourcesByMode.alpine])],
		'并集 = sched 核心 + alpine',
	);

	for (const rel of desc.requires.artifacts) {
		assert.ok(fs.existsSync(path.join(REPO, rel)), `requires.artifacts file is missing: ${rel}`);
	}
	assert.ok(desc.requires.tools.includes('make'));
	assert.ok(desc.requires.tools.includes('qemu-system-x86_64'));

	for (const name of CAPABILITIES) {
		assert.equal(typeof desc.capabilities[name], 'boolean', `capabilities.${name} must be boolean`);
	}
	assert.equal(desc.capabilities.cache, false, 'x64 端不提供磁盘页缓存（§4.3）');
	assert.equal(desc.capabilities.build, true);
	assert.equal(typeof desc.notes, 'object', 'describe().notes 记录本机基线（对象，含 defaultMode）');
	assert.ok(Array.isArray(desc.notes.points) && desc.notes.points.length > 0, 'notes.points 应记录基线事实');
});

test('plan(sched) names make x86-sched + the qemu argv, with no blockers here', (t) => {
	const plan = M.plan({ mode: 'sched' });
	assert.equal(plan.arch, 'c6os-arch-x64');
	assert.equal(plan.mode, 'sched');
	assert.ok(plan.artifacts.length > 0);
	assert.equal(plan.artifacts[0].path, 'build/x86/sched-disk.img');
	assert.ok(plan.artifacts[0].minBytes > 0);

	const build = plan.steps.find((step) => step.name === 'build');
	const boot = plan.steps.find((step) => step.name === 'boot');
	assert.ok(build, 'plan 缺 build 步骤');
	assert.equal(build.cmd, 'make');
	assert.deepEqual(build.args, ['x86-sched']);
	assert.deepEqual(build.writes, ['build/x86/sched-disk.img']);
	assert.equal(build.cwd, REPO);
	assert.ok(boot, 'plan 缺 boot 步骤');
	assert.match(boot.cmd, /qemu-system-x86_64$/);
	assert.ok(boot.args.includes('format=raw,file=build/x86/sched-disk.img,if=ide'));
	assert.ok(boot.args.includes('-nographic'));
	assert.ok(boot.args.includes('-serial'));
	assert.ok(boot.args.includes('-no-reboot'));

	if (!QEMU || !M.resolveTool('make')) {
		t.skip('本机缺 qemu/make：plan 应报 blocker，这条断言的前提不成立');
		return;
	}
	assert.deepEqual(plan.blockers, [], `这台机器上 sched plan 不该有 blocker: ${JSON.stringify(plan.blockers)}`);
});

test('plan(user) reports the ptrace.o baseline blocker exactly while the Makefile lacks it', () => {
	const block = userObjectBlock();
	const plan = M.plan({ mode: 'user' });
	const blocker = plan.blockers.find((item) => item.code === 'EBASELINE');

	assert.equal(plan.mode, 'user');
	assert.equal(plan.steps[0].args[0], 'x86-user');
	assert.equal(plan.artifacts[0].path, 'build/x86/user-disk.img');
	assert.equal(plan.steps[1].args.find((arg) => arg.startsWith('format=raw,file=')), 'format=raw,file=build/x86/user-disk.img,if=ide');

	if (block == null) {
		assert.fail('Makefile 里找不到 `ifeq ($(X86S_NAME),user)` 对象表：plan(user) 必须报 EBASELINE 而不是假装能跑');
	}
	const hasPtrace = /\/obj\/ptrace\.o\b/.test(block);
	if (hasPtrace) {
		assert.equal(blocker, undefined, `Makefile 的 user 对象表已有 ptrace.o，plan(user) 不该再报 EBASELINE: ${JSON.stringify(blocker)}`);
	} else {
		assert.ok(blocker, 'Makefile 的 user 对象表缺 ptrace.o：plan(user) 必须报 EBASELINE');
		assert.match(blocker.reason, /ptrace\.o/);
		assert.match(blocker.reason, /lx_ptrace/);
	}
});

test('the x64 end defaults to alpine: 25-source union + linux ABI in the same run', async () => {
	const desc = M.describe();
	// The default is the only mode that shows both halves at once, so both the
	// export and the descriptor must say alpine — and the descriptor must expose
	// the end-wide union (25), the same 25 a single alpine run compiles.
	assert.equal(M.DEFAULT_MODE, 'alpine');
	assert.equal(desc.notes.defaultMode, 'alpine');
	assert.equal(desc.notes.defaultModeReason.includes('kernel/*.c6'), true, 'notes 要写清默认模式的理由');
	assert.equal(typeof desc.notes.coldCache, 'string', '冷缓存要联网下载 Alpine minirootfs，notes 必须写实');
	assert.ok(desc.notes.points.some((point) => point.includes('快路径')), 'notes.points 要保留快路径说明');
	// Descriptor = 本端并集（25）；单次 alpine 运行编的也是 25（基础核心 + VFS + NET）。
	assert.equal(desc.kernelSources.length, 25, `并集应是 25（实际 ${desc.kernelSources.length}）`);
	assert.equal(M.kernelSourcesForMode('alpine').length, 25, 'alpine 单次运行编 25 个 kernel/*.c6');
	assert.equal(M.kernelSourcesForMode('sched').length, 6);
	assert.equal(M.kernelSourcesForEnd().length, 25, 'kernelSourcesForEnd() 与 describe().kernelSources 一致');

	// plan() 的默认与 run() 一致（都是 alpine），三个模式仍可显式选择。
	assert.equal(M.plan().mode, 'alpine');
	assert.deepEqual(M.modes().map((mode) => mode.id), ['sched', 'user', 'alpine']);
	assert.equal(M.plan({ mode: 'sched' }).mode, 'sched');
	assert.equal(M.plan({ mode: 'user' }).mode, 'user');
	assert.deepEqual(M.qemuArgs(), M.qemuArgs('alpine'), 'qemuArgs() 默认走 alpine 的 CD 启动');

	// Prove run()'s default without booting anything: the missing-qemu path
	// returns before any build, and the evidence still names the mode.
	const ev = await M.run({ qemu: null, quiet: true });
	assert.equal(ev.mode, 'alpine', 'run() 的默认模式必须是 alpine');
	assert.equal(ev.ran, false);
	assert.match(ev.reason, /^EQEMU: /);
	assert.equal(ev.linuxAbi.used, true, '默认模式下 linux ABI 是 in use 的');
});

test('run(sched) really builds the disk and boots it under qemu', async (t) => {
	if (!QEMU) {
		t.skip('EQEMU: 本机没有 qemu-system-x86_64，真启动用例需要它');
		return;
	}
	const started = Date.now();
	const ev = await M.run({ mode: 'sched', timeoutMs: 240000, quiet: true });
	const elapsed = Date.now() - started;

	assert.equal(ev.arch, 'c6os-arch-x64');
	assert.equal(ev.contract, 1);
	assert.equal(ev.ran, true, ev.reason);
	assert.equal(ev.ok, true, ev.reason);
	assert.equal(ev.exitCode, 0);
	assert.equal(ev.reason, undefined);

	// The kernel's own bytes, not ours.
	assert.ok(ev.boot.markers.includes('c6os x86 sched test'), `markers: ${ev.boot.markers.join(', ')}`);
	assert.ok(ev.boot.markers.includes('PASS: x86 sched'), `markers: ${ev.boot.markers.join(', ')}`);
	assert.ok(ev.boot.output.includes('PASS: x86 sched'));
	assert.ok(ev.boot.output.includes('order: ABab'));
	assert.ok(ev.boot.ms > 0 && elapsed < 240000);

	assert.equal(ev.kernel.source, 'native');
	assert.equal(ev.kernel.artifact, 'build/x86/sched-disk.img');
	assert.match(ev.kernel.sha256, /^[0-9a-f]{64}$/);
	assert.ok(ev.kernel.bytes >= 512 * 1024);
	// Evidence is the mode's own list (docs §3.4 "实际编译清单"), never the
	// descriptor's 25-file end-wide union.
	assert.equal(ev.kernel.sourcesScope, 'mode');
	assert.equal(ev.kernel.sources.length, 6, `sched 单次运行编 6 个 kernel/*.c6（实际 ${ev.kernel.sources.length}）`);
	assert.ok(ev.kernel.sources.includes('kernel/task.c6'));
	assert.ok(ev.kernel.sources.includes('kernel/tick.c6'));

	assert.equal(ev.linuxAbi.supported, true);
	assert.equal(ev.linuxAbi.used, false, 'sched 模式没有用户态，linuxAbi 不该声称用过');
	assert.equal(ev.linuxAbi.entry, 'int 0x80');

	for (const name of ['build', 'artifact', 'marker', 'boot-terminated']) {
		const check = ev.checks.find((item) => item.name === name);
		assert.ok(check, `证据缺 check: ${name}`);
		assert.equal(check.ok, true, `${name}: ${check.detail}`);
	}
	assert.equal(ev.commands.length, 2);
	assert.equal(ev.commands[0].exitCode, 0);
	assert.ok(ev.commands[1].args.includes('format=raw,file=build/x86/sched-disk.img,if=ide'));
}, { timeout: 300000 });

test('run(user) reaches ring3 and prints hello from ring3 (skips while the Makefile fix is absent)', async (t) => {
	const plan = M.plan({ mode: 'user' });
	const blocker = plan.blockers.find((item) => item.code === 'EBASELINE');
	if (blocker) {
		t.skip(`user 模式被基线红挡住（${blocker.code}）：${blocker.reason}`);
		return;
	}
	if (!QEMU) {
		t.skip('EQEMU: 本机没有 qemu-system-x86_64，真启动用例需要它');
		return;
	}

	const ev = await M.run({ mode: 'user', timeoutMs: 300000, quiet: true });
	assert.equal(ev.ran, true, ev.reason);
	assert.equal(ev.ok, true, ev.reason);
	assert.ok(ev.boot.markers.includes('hello from ring3'), `markers: ${ev.boot.markers.join(', ')}`);
	assert.ok(ev.boot.output.includes('hello from ring3'));
	assert.equal(ev.kernel.artifact, 'build/x86/user-disk.img');
	assert.match(ev.kernel.sha256, /^[0-9a-f]{64}$/);
	assert.equal(ev.kernel.sources.length, 0, 'user 镜像不编 kernel/*.c6（X86S_C6 := $(X86S_MAIN)）');

	assert.equal(ev.linuxAbi.supported, true);
	assert.equal(ev.linuxAbi.used, true, 'user 模式就是 int 0x80 的入口证据');
	assert.equal(ev.linuxAbi.entry, 'int 0x80');
	assert.equal(ev.linuxAbi.marker, 'hello from ring3');
	assert.ok(ev.linuxAbi.guest, 'user 模式要写清被引导的客机');
	assert.match(ev.linuxAbi.guest.sha256, /^[0-9a-f]{64}$/);
}, { timeout: 360000 });

test('an unknown mode is refused with a typed error; a missing qemu is evidence, not a throw', async () => {
	await assert.rejects(
		() => M.run({ mode: 'tick' }),
		(error) => {
			assert.equal(error.code, 'EBADMODE');
			assert.match(error.message, /tick/);
			assert.match(error.message, /sched/);
			return true;
		},
	);
	assert.throws(
		() => M.plan({ mode: 'tick' }),
		(error) => error.code === 'EBADMODE',
	);

	// No qemu -> ran:false/ok:false with an actionable reason, never a throw
	// (and never a build: the check happens up front).
	const ev = await M.run({ mode: 'sched', qemu: null, quiet: true });
	assert.equal(ev.ran, false);
	assert.equal(ev.ok, false);
	assert.match(ev.reason, /^EQEMU: /);
	assert.equal(ev.exitCode, 1);
	assert.deepEqual(ev.boot.markers, []);
	assert.ok(ev.checks.some((check) => check.name === 'qemu' && check.ok === false));
});