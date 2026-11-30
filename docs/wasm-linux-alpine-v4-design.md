# wasm-linux → Alpine 功能等价 + V4 工具链自举（设计草案）

## 目标与非目标

- **目标**：在现有 `wasm32-linux`（musl wasm32、asm-generic syscall 号、32 位
  指针/结构布局）上，让 Alpine 的常用用户态程序**重编到 wasm32-linux 后**
  能完整使用；并让 `c6` / `make` / `clang` 工具链本身也是 wasm32-linux
  二进制，在 guest 内**不依赖宿主 spawn 桥**完成 `make check-wasm-core`
  （产出 `build/wasm-core/c6os.wasm`）。这是 design.md §5 的 **V4**。
- **非目标**：运行未经重编的 x86-64 Alpine 二进制（那需要 qemu-user 级
  指令模拟，不是 ABI 兼容层）；把 wasm32 说成 x64 ABI（指针宽度、调用约定、
  结构布局都不同，只能追求**功能等价**）。

## 验收标准（全部可脚本化）

1. `tools/wasm-linux/linux-host.mjs` 覆盖 Alpine 基础包所需 syscall，模块
   import 仍仅 `linux.*`，无 `wasi_snapshot_preview1` / `env.*`。
2. Alpine 子集（至少 busybox、coreutils 常用命令、bash、make）以
   wasm32-linux 静态重编，现有 `check-wasm-linux-busybox` 等矩阵扩展后全绿。
3. `c6` 编译器、`make`、链接器均为 wasm32-linux 二进制；在 guest 内运行
   `make check-wasm-core` 退出 0，`build/wasm-core/c6os.wasm` 存在且可被
   guest 内验证器消费。**运行过程中 `hostExec` 必须关闭**（证明 V4）。
4. `node tools/wasm-git/check-git.mjs`、`make check-wasm-secrets` 保持 PASS。
5. 报告明确列出仍未覆盖的 x64 ABI 能力（例如 64 位指针、dlopen、
   ptrace、真实信号投递、PTY 作业控制、持久块设备配额）。

## 分解

- **P0 差距审计**：统计 Alpine 基础包（busybox/coreutils/bash/make/c6）
  实际调用的 syscall，与宿主已实现表逐项对照；按“阻塞编译 / 阻塞运行 /
  仅高级功能”分级，给出函数签名与结构布局。审计已确认两个“假成功”点：
  `ppoll` 对所有合法 fd 都报告请求中的 events，`FIONREAD` 恒为 0；在补
  pipe/socket 前必须先修成按真实 fd 状态返回。
- **P0 硬阻塞探针（步骤 0）**：`make check-wasm-core` 的链路除了 wasm32 的
  c6，还包含 native `clang`/`wasm-ld` 和 native `node` 验证器。若 c6、
  链接器、验证器不能全部 wasm 化，补再多 syscall 也到不了 V4；必须先做
  可行性探针，再决定 P1/P2 的投入。
- **P1 ABI 核心**：补 `mmap`/`munmap`、`clone`/`execve`/`wait4`、
  `pipe2`、futex、信号（含 `rt_sigaction` 真实投递）、socket/connect/DNS、
  PTY/ioctl；明确哪些在 wasm 单地址空间内只能语义模拟，且如何诚实标注。
- **P2 Alpine 包重编流水线**：用 musl wasm32 sysroot 交叉构建 Alpine 子集，
  产出可复现脚本与校验和；避免直接引入宿主二进制。审计确认现有
  `tools/wasm-alpine/` 是 WASI PoC（node:wasi 宿主），不是 wasm32-linux；
  应新建 `tools/wasm-alpine-v4/` + `build/wasm-alpine-v4/`，从 aports
  `3.20-stable` 的 APKBUILD 取 make 4.4.1 / coreutils 9.5 / bash 5.2.37
  的版本与 sha256，沿用 `build-git.sh` 的 pin+stamp 纪律。BusyBox 需要在
  现有 `SH_IS_NONE` 配置之外增加 `CONFIG_SH_IS_ASH=y` 变体，否则 make
  配方无法在 guest 内执行。
- **P3 工具链 wasm 化**：把 c6（C 源码，去掉 x86 inline asm 依赖）、
  make、clang/LLD 或等价最小链接器编到 wasm32-linux；必要时先把
  BusyBox 的 shell 能力补齐以跑 Makefile。可行性探针结果：11/14 个 c6
  核心 TU 已能用 wasm32-linux sysroot 无诊断编译；wasm32 compiler-rt 的
  long-double builtins 已在 wasi-sdk 21 的 archive 中找到（21 个候选 archive
  均定义 `__extenddftf2` 等 6 个符号），补上后 c6 全核链接得到 1.55 MB 的
  合法 wasm（仍靠 `--allow-undefined` 留下 51 个 host import）。剩余阻塞：
  `llvm-link.c:149` 的 `fork/exec/waitpid`、`libtcc.c`/`tccrun.c` 的
  `dlopen`/`mmap`、3 个仍未编过的 TU、guest 内最终链接器；`c6c` 自身仍拒绝
  `--target=wasm32-*`（`main.c6:782`）。c99→wasm 探针进一步确认：
  原生工具链下 `c6 -c99` → clang 可产出合法 wasm（`min.wasm` 3962 B，
  `main()=42`；`tick.wasm` 2217 B，`hz=100`）；但 c6c 自举到 wasm32 仍未打通
  —— `--emit-c` 能产出 20 MB C/9688 符号，clang+wasm-ld 能链接出 43 MB 模块，
  Node 实例化时报 `s_ax_insn` 的 `local count too large`，且 `env.syscall`
  被 clang 降成 32 位（c6c 的 64 位 syscall ABI 被截断），本机也没有 wasm 版
  clang/LLD。GNU make 4.4.1 已按 pins 中的 aports APKBUILD 交叉编到
  wasm32-linux（`build/wasm-alpine-v4/make/make.wasm`，284625 B，import 仅
  `linux.syscall`/`linux.get_thread_area`）：`-n` dry-run 通过，真实配方因
  缺 fork/exec 返回 127（诚实失败，不假成功）。c6 核心 16/16 TU 已在
  `tools/wasm-c6-compat/build-c6.sh` 中严格链接（无 `--allow-undefined`）成
  892102 B 的 `c6.wasm`，import 仅 `linux.syscall`/`linux.get_thread_area`，
  在 guest 内 `--version` 退出 0；`fork`/`system` 为诚实 ENOSYS shim，真正编译
  仍需 guest fork/exec 与链接器。这说明
  V4 是数周到数月的工程，不是单个补丁。用户指出可走 c99 路径
  （`c6 --emit-c` → wasm32 clang）：`tools/wasm-probe/c6/` 已证明该组合能
  把 `.c6` 编成 wasm；P3 应优先探明能否用同一路径把自托管 `c6c` 编成
  wasm32-linux 二进制，从而绕开 x86 后端与 `--emit-llvm` 的 guest 链接器
  问题。仍需解决：编译器自身在 guest 内运行，以及 guest 内的 C→wasm 链接。
- **P4 V4 验收与文档**：新增 `check-wasm-alpine-v4` 目标，`hostExec` 关闭，
  全链 PASS，更新 design/README 的档位表。

## syscall 审计要点（P0）

- 宿主当前 59 个 dispatch 号中，`rt_sigaction`/`rt_sigprocmask`、
  `getpid`/`gettid`、`umask`、`prlimit64` 写侧等都是**假成功 stub**，不能
  算功能支持；`statx(291)` 故意返回 `-ENOSYS` 以触发 musl 回退，必须保持。
- 编译/链接级阻塞：`fork`/`vfork` 无符号、`mmap(222)`/`munmap(215)` 缺失、
  `linux.copy_siginfo` import、wasm32 compiler-rt 的 128 位浮点 helper。
- 运行级阻塞：`wait4(260)`、`pipe2(59)`、`clone(220)`/`execve(221)`、
  真实信号（134/135/139/132/129/131）、`TCSETS`/`TIOCSWINSZ`、
  socket 链 198-212 + DNS、`fchmod/fchown/linkat`、`pread64(67)`、真实
  `umask`。结构布局已实测：`sigaction=140`（mask@4/flags@132/restorer@136，
  内核 sigset 仅 8 B）、`rusage=152`、`sockaddr_in=16`、`sockaddr_in6=28`、
  `msghdr=28`、`termios=60`。
- 另发现一个真实 VFS bug：`statAt(-100,'/',AT_SYMLINK_NOFOLLOW)` 返回
  EACCES，导致 `busybox ls -l /` 失败；这类具体缺陷优先于新增 syscall。

## V4 关键路径（审计结论）

必须完成，否则 V4 验收无意义：

0. c6 / 链接器 / 验证器全部 wasm32 化（当前最大硬阻塞，11/14 个 c6 TU
   可编但整链缺 builtins 与 fork/exec）；
1. host 多实例/每进程状态重构（当前 `runWasm` 只有一个 Instance、一个
   memory、一个 cwd、一个 TLS scalar）；
2. `ppoll`/`FIONREAD` 按真实 fd 状态返回（当前是假成功）；
3. guest 内 `pipe2` + `clone`/`execve`/`wait4`，并让 `getpid` 返回真实
   不同 PID；
4. 每进程 cwd/fd 继承 + 能在 guest 内跑 Makefile 配方的 shell（BusyBox
   ash 变体）。

可延后但必须在报告里标注“不支持”：协作式线程/futex、真实信号投递、
socket/DNS、PTY/作业控制、dlopen、强制配额与块设备语义。没有 COW fork、
没有并行线程、没有真实信号；guest FS 是映射到宿主目录的 chroot 式视图。

## 当前进展（2026-，持续更新）

以下结果均已由集成者独立运行验证，且**不**代表 V4 完成：

- Asyncify fork/execve/wait4 已集成到 `linux-host.mjs`：专用 async import
  `linux.fork`，每进程快照线性内存与导出全局（尤其 `__stack_pointer`），
  guest VFS 内 `execve` 启动第二个 wasm，`wait4` 同步回收。`clone(220)`
  仍为 `-ENOSYS`。`node tools/wasm-linux/check-fork.mjs` PASS。
- `build/wasm-linux/busybox.wasm` 已启用 `CONFIG_SH_IS_ASH`，23 个 applet，
  提供 guest `/bin/sh`；`node tools/wasm-linux/check-make-recipe.mjs` PASS：
  GNU make 4.4.1 重链 `forkshim.c` 并 Asyncify 后，真实配方通过
  `fork → execve(/bin/sh) → write → exit_group → wait4` 执行成功（marker
  `built\n`，rc=0）；失败配方 rc=2 且报 `Error 1`，未假成功。
- `node tools/wasm-v4/check-v4.mjs` 以 `hostExec: disabled` 证明 guest 内
  `git rev-parse/init/update-ref/read-tree/checkout-index` + async make + sh
  可跑通。早期版本默认 rc=2 并打印
  `PARTIAL: V4 clone->make->check: clone stage blocked`；该 PARTIAL 已被
  Asyncify git + 真实 pipe2 修复取代，当前默认 rc=0。
- `git clone file:///src /clone` 现已在 guest 内真实跑通：wasm-git 重链
  `forkshim.c` 并 Asyncify（`linux.fork`），宿主补 pipe2/真实管道 fd 与
  非 root 子进程 trap 时的同步回收；12011 个对象的 upload-pack 包真正经
  guest 管道传输并 checkout。`node tools/wasm-v4/check-v4.mjs` 默认 rc=0：
  `PASS: V4 wasm git clone -> make in cloned worktree -> host check;
  HEAD=5a2c3402ec7e17d58dcdab037f2e7990a8a7c802, marker="v4-marker\n",
  hostExec=disabled`。git/make/sh 三者 import 均为
  `linux.fork`/`linux.get_thread_area`/`linux.syscall`。注意：这证明的是
  clone→make→宿主检查的纯 wasm 链，**不等于**整个 `make check-wasm-core`
  已在 guest 内完成（c6 真实编译与 wasm 链接器仍缺）。
- c6 核心 16/16 TU 严格链接为 `c6.wasm` 892102 B，guest 内 `--version`
  退出 0；`fork`/`system` 仍是诚实 ENOSYS shim，真正 c6 编译未完成。
- 已知相邻缺陷：ash 的纯内建非零退出（`exit 1`、`false` 无外部 applet）
  在 `exit_group(94)` 前触发 `unreachable`，宿主 `wait4` 随后返回
  `-EIO(-5)`；V4 失败路径验收应使用外部 wasm applet，或后续修 host/signal shim。

## 最终验收结果（V4 部分达成）

- **V4 clone→make→host check 纯 wasm 链 PASS**：`make check-wasm-v4` rc=0，
  `PASS: V4 wasm git clone -> make in cloned worktree -> host check;
  HEAD=5a2c3402ec7e17d58dcdab037f2e7990a8a7c802,
  marker="v4-marker\n", hostExec=disabled`。git/make/sh 的 import 均为
  `linux.fork`/`linux.get_thread_area`/`linux.syscall`。这是真正的 12011 对象
  本地 clone，upload-pack 数据经 guest pipe2 传输。
- **Alpine 子集可复现交叉构建 PASS**：`tools/wasm-alpine-v4/build-subset.sh`
  从 pin 的 aports 3.20-stable/coreutils 9.5 构建 echo/cat/ls，摘要校验通过，
  import 仅 `linux.syscall`/`linux.get_thread_area`，guest smoke 全部 rc=0。
- **c6 guest 内真实编译 PASS（有边界）**：`check-c6-compile.mjs` 在
  hostExec 关闭时，`c6 -c` 产出真实 ELF64 ET_REL x86-64 目标文件（含符号
  `add`/`probe`），`c6 -ar` 产出真实 archive。`c6 file.c -o program` 仍失败
  （缺 `crt1.o`/`crti.o`，无 guest clang/LLD），因此**不声称**整链自举完成。
- 全套回归：`check-fork`/`check-fs`/`check-busybox`/`check-make-recipe`/
  `check-git`/`check-bootstrap`/`check-v4`/`check-c6-compile`/`check-wasm-secrets`
  均 PASS。此后又陆续补上 `check-socket`、`check-signal`、
  `check-ll-link`（globals/i64），但尚未覆盖：线程/futex、AF_INET/DNS、
  PTY/作业控制、dlopen、64 位指针、完整 Alpine 包集与 guest 内最终链接器。

## 后续缺口收敛（R2）

上一轮已把 V4 的 clone→make→host check 打通，剩余工作集中在三处：
1. Alpine 程序覆盖：在已验证的 BusyBox ash、coreutils echo/cat/ls 之外，
   继续按 pin 重编 bash 等非交互程序，并逐项标注 job control/TTY 缺口。
2. ABI 覆盖：pipe2/execve/wait4 已有真实实现；socketpair、信号投递、
   PTY 仍待按“真实 fd/真实投递”标准补齐，禁止假成功 stub。
3. 编译器闭环：c6 在 guest 内可做预处理、`-c`、`-ar`；`--emit-llvm`
   与最终链接仍需验证/替代。没有 guest clang/LLD 前不得声称整链自举。

## R2/R3 进行中记录

- 已提交并验收：`check-socket.mjs`（AF_UNIX socketpair 真实双向 fd、EOF、
  EPIPE、跨 fork 继承）、guest c6 `--emit-llvm` 真 IR、受限 IR→wasm 写出器
  （guest 内解析真实 `.ll` 并写出合法 wasm，`main()=42`，`phi` 负例 rc=3）、
  链接器可行性与 ABI 差距矩阵文档。
- 已提交并验收：真实信号投递、PTY 核心（master/slave 双向字节队列、termios、
  winsize、ECHO/ICANON、EOF/EPIPE、非 TTY `-ENOTTY`）、bash 5.2.26 有界非交互
  构建、IR 写出器对 initialized globals/i64/真实函数指针 `call_indirect`/ctor
  的覆盖（`main()=42/12/4/8`）、guest 内结构验证器（接受 guest 产出 wasm，
  拒绝 bad magic/截断 LEB/function-code 计数不符等 7 类畸形输入；**明确只是
  结构检查，不是完整 spec validator**）。
- 尚未完成、不得提前宣布：`/dev/pts`/`ptsname`/控制终端/进程组/作业控制、
  AF_INET/DNS、线程/futex、dlopen、64 位指针、完整 c6os IR 覆盖、wasmized
  clang/LLD。完整 `make check-wasm-core` 在 guest 内仍未跑通。

## 第 2 轮收敛计划（R4）

1. **保持已验收链不回退**：`check-v4`/`check-fork`/`check-socket`/
   `check-signal`/`check-make-recipe`/`check-c6-ir`/`check-ll-link`/
   `check-git`/`check-bootstrap` 必须全绿，且 V4 仍 `hostExec=disabled`。
2. **Alpine 程序覆盖**：完成 bash 5.2.37 的 wasm32-linux 重编与 guest
   smoke；非交互式脚本/循环/变量/命令替换必须真跑，PTY 相关行为按缺口
   标注，不能假成功。
3. **ABI 缺口**：在真实 fd/真实投递标准下补 PTY/termios 核心 ioctl；
   明确 `clone`/futex、AF_INET/DNS、dlopen、64 位指针仍不支持。
4. **工具链闭环**：在 guest IR→wasm 写出器中补间接调用/ctor 覆盖；目标
   是让一个更接近 c6os 的真实 IR 片段在 guest 内翻译为合法 wasm 并得到
   与原生语义一致的结果，而不是硬编码返回值。
5. **验收边界**：只有 `make check-wasm-core` 在 guest 内以 `hostExec`
   关闭完整退出 0、产出 `build/wasm-core/c6os.wasm` 且经 guest 验证器
   消费，才可宣布目标完成；本轮之前一律保留 active goal。

## 第 3 轮结果（R5）

1. **真实 c6os IR 闭环探针已通过两个 TU**：`check-c6os-ir.mjs` 在 guest 内
   把 `tests/wasm/wasm_core_main.ll`（38911 B）与 `kernel/tick.ll`（12832 B）
   翻译为合法 wasm（8318 B / 2592 B），`WebAssembly.validate` 通过，且
   `os_tick_hz()=100`、`t1=3`、`ms_to_ticks(1234)=124` 等与 IR oracle 一致；
   两个 fixture 的 unsupported 计数均为 0。扩展覆盖了字符串池 globals、
   alias、declared import、`llvm.memset`、常量 GEP-in-`ptrtoint`、后向分支
   循环及 void return。剩余 3 个 c6os TU 尚未逐项验收，不得声称全核完成。
2. **AF_INET loopback UDP 已真实实现**：`check-inet.mjs` 验证 bind/端口冲突、
   双向 datagram、`sockaddr_in` 源/目的、EAGAIN/ECONNREFUSED/EPIPE/EOF、
   `read`/`write` 与 ppoll 就绪；SOCK_STREAM/TCP、sendmsg/recvmsg、socket
   options、AF_INET6、非 loopback 路由与 DNS 仍缺。
3. **Alpine 常用程序扩展**：coreutils 9.5 已按 pin 增加 `mkdir`/`rm`/`cp`/
   `mv`/`printf`/`test`，全部 guest VFS smoke 字节精确、退出码正确；bash
   的非交互 stdout 正确但退出 trap 边界仍文档化，未改善。
4. **验收边界不变**：`make check-wasm-core` 在 guest 内 `hostExec` 关闭完整
   退出 0 才可宣布目标完成；本轮之前 goal 保持 active。

## 第 4 轮后续计划（R6）

1. **补齐 c6os IR 覆盖**：在已通过的 `wasm_core_main.ll` 与 `tick.ll` 之外，
   把 `port_wasm.c6`、`c6os_wasm.c6`、`wasm_syscall.c6` 三个真实 TU 也在 guest
   内翻译为合法 wasm；逐项报告 unsupported 指令与计数，禁止跳过指令。
2. **guest 多模块合并**：实现一个 guest 内的 wasm 模块合并器（解析多个已翻译
   wasm 的 type/function/global/export/import/code/data，解析跨模块引用并
   产出单个合法 wasm），目标是把 5 个 TU 的译文合并成一个可验证模块。
   这不等同于 clang/LLD，但能验证 guest 自链接的可行性。
3. **guest 全链验收**：构造 `hostExec` 关闭的 `make check-wasm-core` 等价检查：
   guest c6 `--emit-llvm` → guest IR→wasm → guest 合并 → guest 结构验证 →
   guest 运行核心导出。若任一环失败，必须给出精确失败环节，不得跳过。
4. **完成判据不变**：只有 guest 内完整跑通并产出 `c6os.wasm` 才可宣布目标
   完成；此前 goal 保持 active。

## R6 当前进展与剩余阻塞

`node tools/wasm-c6-compat/check-wasm-merge.mjs` PASS：guest 内 4 模块
（core/tick/extra/fp）合并后，`fp_call_through(20,22)=42`，合并器确实把
`call_indirect` 的模块内表索引按 `tablebase` 重定位；畸形输入仍逐项报错，
native 工具 spawn 日志为空。`check-guest-wasm-core.mjs` 也已走通
c6os 5 TU 的 guest 翻译、合并和 guest 结构验证：

```
wasm-merge: 5 modules -> /c6os.wasm (121578 bytes, 78 defined funcs, 20 data segs)
wasm-validate: PASS: wasm-validate: c6os
```

但全链仍未 PASS：host oracle 调用合并后的 `c6os_run()` 会无限循环（用
`tools/wasm-run/run-wasm-core.js` 对同一 `c6os.wasm` 复现，10s 超时），
没有输出 `c6os wasm core: hello`。根因不是数据段或 wasm 结构，而是
**跨模块函数指针的 table base 归属**：

- `wasm_core_main.ll` 用 `ptrtoint ptr @wasm_core_task to i64` 把任务入口
  物化为 wasm table 索引，传给 `c6os_wasm` 的 `wasm_task_create` 保存；
- `c6os_wasm` 的 `wasm_sched_run` 在**另一个模块**里执行 `call_indirect`；
- 当前合并器只在调用点加“调用者模块”的 `tablebase`，不知道指针来自
  `wasm_core_main`，于是调度到错误函数并进入死循环。

下一步修复必须把函数指针在**物化点**（`ptrtoint ptr @func`）就重定位，而
不是只在调用点加重定位；这需要 `wasm-ll-link` 输出函数指针常量位置元数据，
`wasm-merge` 按该模块的 `tablebase` 改写，并同步更新 `check-wasm-merge` 的
断言。修复前不得把“5 TU 可翻译/可合并/可结构验证”当成全核运行通过，也
不得用 host oracle 超时冒充 PASS。

## 风险

- wasm 单实例无真实 fork COW；线程需要 shared memory + futex + TLS 切换，
  可能只能先支持协作式调度。
- musl wasm32 的 `mmap` 缺失使 git/c6 的 mmap 回退路径成为必需；要补
  guest 地址空间与文件映射的一致性。
- c6 编译器当前是 native x86 二进制，含大量目标相关代码；wasm 化的工作
  量可能主导整个目标，需要先做可行性探针再定排期。
- 内存与仓库体量：Alpine 工具链 + c6os checkout 可能超过当前 VFS/heap 配额。
- 不可把 opt-in 宿主 spawn 桥的结果冒充 V4；验收必须显式关闭它。
