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
- `build/wasm-linux/busybox.wasm` 已启用 `CONFIG_SH_IS_ASH`，41 个 applet
  （F1 扩展后；含 `ps`/`top`/`free` 与实时 `/proc`），提供 guest
  `/bin/sh`；`node tools/wasm-linux/check-make-recipe.mjs` PASS：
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

已达成（guest 内、`hostExec` 关闭）：

- `node tools/wasm-c6-compat/check-wasm-merge.mjs` → 最后一行
  `PASS: guest wasm module merger`；4 模块 fixture 合并后
  `fp_call_through(20,22)=42`，畸形输入（函数/code 计数不符、截断 LEB、
  导出重名）仍逐项报错，native 工具 spawn 日志为空。
- `timeout 120 node tools/wasm-v4/check-guest-wasm-core.mjs` → rc=0，
  最后一行 `PASS: guest full wasm-core chain inside wasm-linux`。5 个真实
  c6os TU 的 guest 翻译 → guest 合并
  （`5 modules -> /c6os.wasm (127639 bytes, 78 defined funcs, 20 data segs)`）
  → guest 结构验证（`PASS: wasm-validate: c6os`）→ 运行：
  `oracle: init=ok ticks_after_host=3 tick_after_sleep=5 final_ticks=5
  yields=0 now_calls=1 exit=0 host_writes=209B`；host oracle 的检查项要求
  写入文本包含 `c6os wasm core: hello`、`ticks=3`、`clock=ok`、`sleep=2`、
  `echo=from-host`、`brk=ok`、`badfd=ok`，任一缺失即 FAIL。
- 结构检查：合并产物的 `WebAssembly.validate` 为 true，section id 为
  1,2,3,4,5,7,9,10,11（无自定义 section）；guest 工具
  `wasm-ll-link.wasm` / `wasm-merge.wasm` / `wasm-validate.wasm` 只导入
  `linux.syscall` 与 `linux.get_thread_area`。产物本身导入 27 个
  `env.c6_wasm_*`（c6os 宿主 ABI，由 oracle 桩解析），不再有未解析导入。

### 跨模块函数指针：物化点重定位

- `wasm-ll-link.c` 在 `ptrtoint ptr @func` 处记录常量操作数在函数体中的
  偏移，函数生成完后换算成**代码段 payload 绝对偏移**（含函数数 LEB 与
  body size/locals），并在模块末尾写自定义 section `c6.fptr`：version 1、
  `uleb(条目数)`、每项 `(uleb(绝对偏移), uleb(函数槽位))`。只记录
  `ptrtoint ptr @function`；`ptrtoint getelementptr @global` 仍走数据段
  重定位，不进入该表。
- `wasm-merge.c` 解析 `c6.fptr` 并保存到对应模块，在最终改写的**精确代码
  偏移**处把 `i32.const`/`i64.const` 加上该模块的 `tablebase`；改写前校验
  原常量等于记录的槽位，重复命中、越界、条目未使用或尾部垃圾一律
  `die()`。带 metadata 的模块不再在 `call_indirect` 前加
  `i32.const base / i32.add`，避免二次相加；没有 metadata 的 legacy 模块
  保留旧调用点加法并显式打日志，不做静默猜测。
- 产物不写回 `c6.fptr`；`check-wasm-merge.mjs` 断言 metadata 非空、合并
  结果在物化点出现 `[i64.const slot+base, local.set]`、不再出现调用点
  `[i32.const base, i32.add, call_indirect]`；全链的
  `wasm_core_task` 跨模块间接调用实测通过。

### 同轮发现并修复的两个运行时缺陷与一个测试 oracle 缺陷

1. **内联 `llvm.memset` 的循环退出分支深度错误**：长度归零后
   `br 1` 回到 memset 循环自身（死循环），改为 `br 2` 跳出循环。修复前
   `wasm_core_task` 本身都无法返回，这是“合并后调用 `c6os_run()`
   不终止”的第二个根因。
2. **所有函数的静态栈帧都从地址 0 开始**：callee 的 prologue 会覆盖
   caller 的活动数据（例如 `emit` 的临时槽清零 `emit_dec` 的数字缓冲区，
   导致数字输出为 NUL），合并后不同模块的帧也互相重叠。现改为**动态
   栈指针**：`memory[0]` 保存共享 sp，prologue 计算
   `base = sp ? sp : 1024; sp = base + frame`，每个 `ret` 前恢复
   `sp = base`；alloca 地址为 `base + 帧内偏移`。跨模块调用与递归按
   LIFO 正确嵌套；栈常量（0/1024/帧内偏移）都低于数据段基址 0x8000，
   不会被数据重定位改写。
3. **`check-c6os-ir` 的 IR oracle 也把每个嵌套调用放在 1024**：动态栈
   修复后 callee 帧不再覆盖 caller，旧 oracle 却仍假设重叠，导致
   `fd_alloc_desc` 期望 127、实际正确值 255。现按 `depth` 分配独立栈槽
   （1024 + depth*3072，最深仍低于 0x8000），并修正 i64 写字节精度与
   i32/i64 有符号比较；`fd_alloc_desc` 实测 255、IR-oracle 255，全部
   `check-c6os-ir` 用例 PASS。

### 剩余边界（未证明的部分）

- core 阶段仍是 **host oracle only**：wasm32-linux guest 内没有嵌套 wasm
  引擎，`wasm-core-run.wasm` 无法实例化 `/c6os.wasm`，因此
  `core-stage=host oracle only (no guest core runner available)`。oracle
  只实例化 guest 已产出的产物、确认导出行为，不生成或修复产物。它的退出
  码优先取 `c6_wasm_exit()`，该导入未被调用时取 `c6os_run()` 的返回值
  （即 `wasm_syscall_exit_code()`，与 `tools/wasm-run/run-wasm-core.js`
  的既有契约一致）。为此本轮对
  `tools/wasm-v4/check-guest-wasm-core.mjs` 做了这一处最小修正：原检查
  忽略返回值，连 native 参考产物也会被判 `exit=null`。这是唯一一处
  `tools/wasm-c6-compat/` 之外的测试驱动改动。
- 动态栈只有 0x8000 以下预算（1024 起，globals 在 0x8000），没有 sp 上界
  检查；当前调用深度远低于预算，若将来加深需补溢出判定。
- `c6.fptr` 只覆盖函数指针常量；数据指针仍依赖数据段区间重定位。
- 链接器/合并器只支持当前 c6 IR 用到的 MVP 子集；遇到不支持的形式仍显式
  `unsupported` 报错并给出函数与行号，不静默跳过。


## 第 5 轮（R7）：guest make 驱动全链（已达成）

本轮把 R6 的直调链路改成 guest 自己的 GNU make 配方，复用仓库主
`Makefile`，不再维护第二套入口：

- 主 `Makefile` 新增 `WASM_GUEST` 开关（默认 `0`，完全保持既有 native
  `check-wasm-core` 行为）。`WASM_GUEST=1` 时：
  - `.ll` 规则调用 guest `WASM_C6`（harness 用 `/bin/c6.wasm`）；
  - `c6os.wasm` 由 guest `WASM_LL_LINK` 逐个把 5 个 `.ll` 翻译成
    `*.ll.wasm`，再由 guest `WASM_MERGE` 合并；
  - `check-wasm-core` 最后执行 guest `WASM_VALIDATE`；
  - 这些配方中没有 `clang`/`wasm-ld`/`node`，也不调用 native c6。
  - guest 模式的 `.ll` 规则**不再**重定向到 `$@.log`：在
    `linux-host.mjs` 下，recipe 对 fork 子进程的 stdio 重定向会让后续所有
    recipe 输出（包括 validator 的 PASS 行）消失；guest c6 的告警因此留在
    make 输出里。native 分支的重定向与行为完全不变。
- 新增 `tools/wasm-v4/check-guest-make-core.mjs`（此前未提交的
  `Makefile.guest` 模板方案已删除，避免两套入口）：把仓库主 `Makefile` 和
  5 个源目录（`include`、`abi/wasm-linux`、`port/wasm`、`tests/wasm`、
  `kernel`）复制进一次性 guest root，装入 `/bin/sh`（Asyncify ash）、
  `/bin/make.wasm`（Asyncify GNU make 4.4.1）、guest `/bin/c6.wasm`、
  `/bin/wasm-ll-link.wasm`、`/bin/wasm-merge.wasm`、
  `/bin/wasm-validate.wasm`，然后只执行 `make check-wasm-core`，环境为
  `WASM_GUEST=1`、`PATH=/bin` 和对应的
  `WASM_C6/WASM_LL_LINK/WASM_MERGE/WASM_VALIDATE`。`hostExec` 显式为
  `{ enabled: false }`；承载 guest 的 node 子进程 PATH 只指向“被调用即失败
  并记账”的 native 工具 shim。native 阶段只构建/复用 guest 工具镜像。
- 新增宿主便利目标 `make check-wasm-core-guest`，它只运行上述 node 驱动；
  真正的链路仍由 guest make 在 wasm-linux 内完成。

实跑验收（本轮）：

```
$ timeout 300 node tools/wasm-v4/check-guest-make-core.mjs
guest make check-wasm-core -> rc=0
...
PASS: wasm-merge: 5 modules -> c6os.wasm
PASS: wasm-validate: c6os
check-guest-make-core: build/wasm-core/c6os.wasm: 127639 bytes (guest merger)
check-guest-make-core: guest validator printed exact line: PASS: wasm-validate: c6os
check-guest-make-core: native tool spawn log: ""
check-guest-make-core: oracle: init=ok ticks_after_host=3 tick_after_sleep=5 \
  final_ticks=5 yields=0 now_calls=1 exit=0 host_writes=209B
PASS: guest make check-wasm-core inside wasm-linux
```

rc=0。guest make stdout 里可见 `/bin/c6.wasm` 5 次、
`/bin/wasm-ll-link.wasm` 循环、`/bin/wasm-merge.wasm` 与
`/bin/wasm-validate.wasm` 各一次；日志还包含 5 次
`... recorded in c6.fptr` 和 `wasm-merge: 5 modules ->
build/wasm-core/c6os.wasm (127639 bytes, 78 defined funcs, 20 data segs)`。
任一环失败按 `BLOCKED at stage build-guest-tools` 或
`FAIL at stage <preflight|build-guest-tools|guest-make|c6|ll-link|merge|validate|oracle|harness>`
结束，没有 PARTIAL 分支。

默认分支回归（不改变 native 行为，dry-run 用临时 `WASM_BUILD` 强制展开配方）：

```
$ make -n WASM_BUILD=/tmp/dry-native check-wasm-core | tail -1
node tools/wasm-run/run-wasm-core.js /tmp/dry-native/c6os.wasm

$ make -n WASM_GUEST=1 WASM_BUILD=/tmp/dry-guest \
    WASM_C6=/bin/c6.wasm WASM_LL_LINK=/bin/wasm-ll-link.wasm \
    WASM_MERGE=/bin/wasm-merge.wasm WASM_VALIDATE=/bin/wasm-validate.wasm \
    check-wasm-core
/bin/c6.wasm ... -o /tmp/dry-guest/kernel/tick.ll kernel/tick.c6
...
for f in /tmp/dry-guest/kernel/tick.ll ...; do /bin/wasm-ll-link.wasm "$f" -o "$f.wasm" || exit 1; done
/bin/wasm-merge.wasm /tmp/dry-guest/kernel/tick.ll.wasm ... -o /tmp/dry-guest/c6os.wasm
/bin/wasm-validate.wasm /tmp/dry-guest/c6os.wasm
```

guest dry-run 中 `clang|wasm-ld|node` 匹配数为 0；默认（`WASM_GUEST=0`）
dry-run 仍显示 native c6 + clang + node runner。回归
`timeout 300 node tools/wasm-v4/check-guest-wasm-core.mjs` 仍为 rc=0，末行
`PASS: guest full wasm-core chain inside wasm-linux`。

### R7 仍存在的边界（未证明的部分）

- core 阶段仍是 **host oracle only**：guest 内没有嵌套 wasm 引擎或 guest
  core runner，`c6os_run()` 由宿主实例化 guest 已产出的 `c6os.wasm` 后
  确认（数字见上），宿主不生成、不修复产物。
- 本轮只覆盖 c6os core 这一条 Makefile 链。V1 的 GitHub HTTPS 已另行由
  `check-bootstrap --https --v1-only` 经宿主 spawn 桥实测通过
  （HEAD=a2c50ac5…），但那是 V1-V3 档位、不是 V4 纯 wasm；guest 内重新
  编译 make/busybox、guest 内 `git clone` 后再驱动该链等组合未在本轮验证。
- `make-recipe-async.wasm`、`sh-async.wasm` 与 `busybox.wasm` 仍是预先构建
  的 guest 镜像；native 阶段只负责构建/复用这些镜像。
- guest 模式依赖调用方把 `WASM_C6`/`WASM_LL_LINK`/`WASM_MERGE`/
  `WASM_VALIDATE` 指向 guest 内可执行文件；主 `Makefile` 里的默认值只是
  native 阶段的产物路径，直接在宿主上跑 `WASM_GUEST=1` 不会自动进入 guest。
- `build/wasm-core/**` 目录由 harness 在 guest root 中预建；裸 guest 单独
  运行该链时需要先创建输出目录。

## 第 6 轮计划（R8）：单会话 V1-V3 组合

R7 证明了 guest make 能在源树里编译，V1 的 GitHub HTTPS clone 也单独通过，
但两者还没有在同一个 guest root 里按 V1→V2→V3 顺序串起来。R8 的验收口径：

1. 新建 `tools/wasm-v4/check-vps-session.mjs`：先构建/复用 guest 工具镜像，
   再创建**一个** guest root，在其中完成
   `git clone -> 校验 HEAD -> guest make check-wasm-core -> guest validator`；
   全程不换 root、不重新拷贝树。
2. clone 阶段允许显式 host spawn 桥（`hostExec` 仅 allow `git`），这是
   §5 允许的 V1-V3 档位；编译阶段必须 `hostExec: { enabled: false }`，
   native tool spawn log 为空。
3. 默认用 `file://` 本地仓库保证离线复现；`--https` 必须能跑通真实
   `https://github.com/c6lang/c6os.git`，记录 clone 的 HEAD。
4. 产物必须是 guest make 在 guest 内新生成的 `build/wasm-core/c6os.wasm`，
   guest validator 输出精确 `PASS: wasm-validate: c6os`，宿主 oracle 只做
   实例化确认。
5. 仍不宣称 uya-agent 已自己驱动这套命令：若没有 agent tool loop，报告
   `agent-driven V3: not yet`，只把脚本化单会话标为 V1-V3 scripted。

### R8 实跑结果（脚本化单会话）

默认 `file://` 入口实跑（当前 HEAD 为 `0ccbdc9`）：

```
$ node tools/wasm-v4/check-vps-session.mjs
PASS: V1 guest git clone via host spawn bridge (allow=["git"]),
  HEAD=0ccbdc9c9aa0c1644af8f4b487aae692289ae951
PASS: V2 guest make check-wasm-core in the cloned tree
  (c6 x5, ll-link x5, merge x1, validate x1), 127639 byte c6os.wasm
PASS: V3 guest validator + host oracle in the same guest root
PASS: V1-V3 scripted single-session clone+build inside wasm-linux
```

- 只创建一个 guest root；V1 clone 的 HEAD 由 guest `git rev-parse` 解析并与
  clone 的 `.git` 实际 HEAD 交叉校验；V2 的 `build/wasm-core/c6os.wasm`
  必须是该次 guest make 新写入（mtime 与 127639 B 都检查），不能复用旧树。
- V2 的 make stdout 证明 `/bin/c6.wasm` 5 次、guest ll-link 循环 5 次、
  guest merge 1 次、guest validate 1 次；`native tool spawn log: ""`。
- V3 在同一 root 重跑 guest validator 得到精确
  `PASS: wasm-validate: c6os`，guest git 仍解析同一 HEAD；host oracle 只
  实例化 guest 产物确认行为。
- 报告明确 `agent-driven V3: not yet`：这是脚本化单会话，不是 uya-agent
  自己发起的工具循环；V4 也未宣称。
- 较早的 HEAD 曾把 `build` 记录为指向另一个 worktree 的绝对符号链接
  （`b7bf063` 已移除）。若照抄，guest 产物会写到本 root 之外；harness
  现在会显式 unlink 该链接、由 guest `mkdir -p` 新建 `build/`，并用
  `realpath` 断言 `.ll` / `.ll.wasm` / `c6os.wasm` 都落在本 root 内。
- `--https` 若克隆到的 HEAD 缺少 `WASM_GUEST=1` 配方，脚本以
  `BLOCKED at stage guest-make`（rc=3）结束并打印克隆 HEAD、Makefile 大小、
  `WASM_GUEST`/`wasm` 计数与 `kernel/tick.c6` 是否存在；不会覆盖上游
  Makefile 来冒充通过。

### R8 HTTPS 实跑结果（代理环境）

`origin/main` 已包含 R7/R8 提交（当前远端 HEAD
`0ccbdc9c9aa0c1644af8f4b487aae692289ae951`），用本机代理跑完整 HTTPS：

```
$ https_proxy=http://127.0.0.1:2334 \
  node tools/wasm-v4/check-vps-session.mjs --https
PASS: V1 guest git clone via host spawn bridge (allow=["git"]),
  HEAD=0ccbdc9c9aa0c1644af8f4b487aae692289ae951
PASS: V2 guest make check-wasm-core in the cloned tree
  (c6 x5, ll-link x5, merge x1, validate x1), 127639 byte c6os.wasm
PASS: V3 guest validator + host oracle in the same guest root
PASS: V1-V3 scripted single-session clone+build inside wasm-linux
```

- clone 的 URL 是真实 `https://github.com/c6lang/c6os.git`；HEAD 由 guest
  git 解析，并与 clone 的 `.git` 实际 HEAD 交叉校验。
- 同一条 `--https` 命令在清空标准代理环境变量后，本轮实测以
  `BLOCKED at stage clone`（rc=3）结束：一次是 native git 连接
  github.com:443 超时，另一次环境报 TLS 连接中断。因此只确认“代理可达时
  HTTPS 全链通过”，不宣称无代理直连；脚本对无网络/无代理保留 BLOCKED，
  不伪造 PASS。
- V2 的每个 TU 都由 guest 内 `/bin/c6.wasm` 生成 IR，guest ll-link/merge/
  validate 完成；`native tool spawn log: ""`。
- 若克隆到的 HEAD 缺少 `WASM_GUEST=1` 配方，脚本改报
  `BLOCKED at stage guest-make`，不覆盖上游 Makefile 来冒充通过。
- 仍未达成的是 **agent-driven V3**：这套命令由脚本驱动，uya-agent 自己
  还没有发起 shell 工具循环；core 仍是 host oracle only，V4 未宣称。


## 风险

- wasm 单实例无真实 fork COW；线程需要 shared memory + futex + TLS 切换，
  可能只能先支持协作式调度。
- musl wasm32 的 `mmap` 缺失使 git/c6 的 mmap 回退路径成为必需；要补
  guest 地址空间与文件映射的一致性。
- c6 编译器当前是 native x86 二进制，含大量目标相关代码；wasm 化的工作
  量可能主导整个目标，需要先做可行性探针再定排期。
- 内存与仓库体量：Alpine 工具链 + c6os checkout 可能超过当前 VFS/heap 配额。
- 不可把 opt-in 宿主 spawn 桥的结果冒充 V4；验收必须显式关闭它。
