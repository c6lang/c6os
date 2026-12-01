# 通用 Linux 程序重编 wasm32：设计与现状（goal-3）

## 0. 一句话

把“能跑 uya-agent”的 wasm-linux syscall 子集，升级成 **可复现的
`wasm32` Linux 用户态工具链**：用 musl 的 wasm32 端口做 sysroot，把通用
Linux 源码程序静态编到 wasm32，经 c6os 的 syscall 导入运行；以
hello → BusyBox/coreutils → 网络客户端 → 多进程/线程的验收矩阵逐级交付。

## 1. 现状（2026-11-30）

### c6os wasm-linux ABI（`abi/wasm-linux/`）

已经能跑真实 uya-agent.wasm（17 MB，含 TUI/HTTPS），但它是**最小可用层**，
不是通用 Linux 运行时：

- 号表是 **Linux x86-64** 号（write=1、socket=41、openat=257…），返回值
  沿用 `-errno`；已实现约 27 个：read/write/close/fstat/lseek/brk/poll/
  dup/dup2/dup3/ioctl/fcntl/openat/socket/connect/send/recv/sendto/recvfrom/
  getsockopt/getcwd/clock_gettime/gettimeofday/nanosleep/exit/getpid/gettid；
  `rt_sigaction`/`rt_sigprocmask` 恒成功。
- 动态模块生命周期：`lx_syscall_wasm` + `c6os_module_load/start/step/exit`；
  guest 只导入 `env.uya_wasm_syscall`。
- 验证：`check-wasm-core`（write/clock/nanosleep/brk/badfd/exit）、
  `check-wasm-load`（伪 agent 动态装载）、`check-wasm-uya-live`（真实 hi）、
  `check-wasm-browser-*`（B0/B2/B3/B4/B5，含真实 TUI 与 Pages）。
- 边界：无 fork/exec/wait/clone/线程/futex、无 mmap/mprotect、无
  epoll/eventfd、无 getdents/readdir、无 mkdir/unlink/rename/fsync、
  无 getrandom/uname/sysinfo、无 bind/listen/accept、无动态链接/`/proc`；
  VFS 是宿主内存 VFS，PTY/termios 只有 TUI shim；c6os 内核线性内存有
  2 MiB 限制，guest 大块 I/O 需跨内存拷贝。

### 通用编译路径（已具备的素材）

- `tombl/musl`（MIT，musl 的 wasm32 端口）：`arch/wasm32` 提供
  `linux.syscall` 导入、`_start`、`wasm_get_args` 自定义 syscall、SjLj；
  号表是 **asm-generic**（read=63、exit=93、socket=198…），不是 x86-64。
- `tombl/distro`（MIT）：BusyBox/bash/coreutils/curl/git/python/lua/sqlite 等
  ~80 个包已用 `wasm32-unknown-linux-musl` 工具链编过；`tombl/linux` 是
  完整 Linux 内核的 wasm 端口（本仓库不 vendor）。
- 本仓库已有：BusyBox 1.38.0 → wasm32-wasip1（wasi-libc 补丁路径，
  `tools/wasm-alpine/`），但它走 WASI Preview1，不是 c6os Linux ABI；
  uya-agent 走生成 C 的 syscall shim，也不是通用 libc。

## 2. 关键决策：两套入口，共用一个内核

**不要**把通用程序的 ABI 硬改成 x86-64 号表：musl wasm32 的 `stat`/
`sockaddr`/`syscall.h` 都是 asm-generic + wasm32 布局，硬改会同时引入
号表与结构体两套不兼容。

建议：

| guest | import | 号表/布局 | 用途 |
|---|---|---|---|
| uya-agent.wasm（现有） | `env.uya_wasm_syscall` | x86-64 号 + 现有布局 | 不改，保 B2/B3/B5 回归 |
| 通用 wasm32-linux 程序 | `linux.syscall` | asm-generic + musl wasm32 布局 | 新工具链 |
| c6os 内部 | 共享 syscall 实现 | 两套入口做号/结构翻译 | 避免两套 VFS/网络 |

c6os 侧新增导出 `linux_syscall_wasm(nr,a1..a6)`（或让宿主 shim 把
`linux.syscall` 翻译成 `lx_syscall_wasm`）；翻译表先覆盖 hello/BusyBox 用到的
子集，再按矩阵扩展。结构差异（`stat`、`timespec`、`pollfd`、`sockaddr`）
在入口处转换，内核内部保持单一实现。

## 3. 分解

### L0：工具链与最小闭环（第一里程碑）

- `tools/wasm-linux/`：固定 `tombl/musl` commit + MIT 许可证；构建脚本
  用 clang/`wasm-ld` 生成 `build/wasm-linux/sysroot/`（`--target=wasm32
  -matomics -mbulk-memory`，静态）。
- 编译 `hello.c`（用 sysroot），Node 最小宿主提供 `linux.syscall`
  （write/exit/wasm_get_args/brk），输出 `hello wasm32-linux`。
- 验收：`make check-wasm-linux-hello`（先加脚本，后接 Makefile）。

### L1：接到 c6os ABI

- `linux.syscall` → c6os `linux_syscall_wasm` 的宿主桥；号/结构翻译；先用
  write/exit/get_args/brk/clock/nanosleep。
- 验收：同一个 hello.wasm 由 c6os.wasm 承载运行，输出经 c6os 的 FD/console。
- 回归：现有 uya-agent `env.uya_wasm_syscall` 路径逐字不变。

### L2：单进程 POSIX 程序

- 补：openat/fstat/read/write/lseek/close/getcwd/getdents64/mkdirat/unlinkat/
  renameat/fsync；`stat` 结构转换；stdio；`getrandom`；`uname`；时间。
- 用 musl sysroot 编 **BusyBox**（或 coreutils 子集）静态程序，跑
  `echo`/`cat`/`ls`/`grep`/`sed`/`wc`/`tar` 矩阵。
- 验收：`make check-wasm-linux-busybox`，与 native 输出对比。

### L3：网络客户端

- socket/connect/send/recv/poll/getsockopt/shutdown/getsockname；DNS 走宿
  主解析（或 DoH）；TLS 由程序自带（openssl/mbedtls）。
- 矩阵：curl/wget（HTTPS 到 opencode.ai 或 example.com）、一个自定义
  C 客户端；验收在 Node 宿主与浏览器 relay 各一条。

### L4：多进程

- clone/execve/wait4 通过宿主 spawn 桥（参考现有 uya-agent Windows funnel
  的 host spawn 语义），支持 `posix_spawn`/`system`/`make` 类程序；
  管道与 fd 继承。
- 明确：不是 COW fork，不能依赖内存继承/父进程状态。

### L5：线程与信号

- wasm threads（SharedArrayBuffer/atomics）或协作线程；futex/pthread；
  signal 仍只做 stub/协作中断；`/proc` 只在必要处给最小视图。

### L6：C++/更多包

- libc++/libstdc++、异常（wasm EH）、TLS、setjmp/longjmp；lua/sqlite/
  jq/git（无 dlopen）矩阵。

## 4. 验收矩阵（每级固定命令）

| 级别 | 命令 | 判定 |
|---|---|---|
| L0 | `make check-wasm-linux-hello` | `hello wasm32-linux` |
| L1 | `make check-wasm-linux-c6os-hello` | 经 c6os 输出同一行；uya-agent 回归不变 |
| L2 | `make check-wasm-linux-busybox` | 8 项 shell 矩阵与 native 一致 |
| L3 | `make check-wasm-linux-net` | 真实 HTTPS 200 / relay 通道 |
| L4 | `make check-wasm-linux-spawn` | `posix_spawn` 子程序输出正确 |
| L5 | `make check-wasm-linux-pthread` | 线程/互斥计数正确 |
| 全局 | `make check-wasm-secrets` | `PASS: no wasm secrets` |

## 5. 最终验收：c6os wasm VPS 自举

用户追加（2026-11-30）：**验收标准是 uya-agent 能在 c6os 的 wasm
用户态 VPS 里 `git clone` 本项目、编译并跑验证命令。** 这是终局门槛，不是
hello 级；拆成可判定的台阶，避免用“能 clone”冒充“能自举”：

| 台阶 | 必须发生的事 | 判定 |
|---|---|---|
| **V1 clone** | wasm guest 里有可用的 `git clone`（HTTPS + DNS），repo 落到**可写持久 FS**；`git log`/`git status` 在 guest 内正确 | `git clone https://github.com/c6lang/c6os.git /work/c6os` 后 `git -C /work/c6os rev-parse HEAD` 输出真实 SHA |
| **V2 build** | guest 内有 `make` + 编译器，能真正产出目标（先选 `make check-wasm-core` 或等价小目标） | 编译命令退出 0，产物在 guest 内存在且可被后续命令使用 |
| **V3 agent 自举** | uya-agent 在 TUI/脚本里完成 V1→V2→验证，不靠宿主 shell 手工步骤 | agent 一次会话里 `clone → cd → make → check` 成功，末行 PASS |
| **V4 纯 wasm（目标）** | git/make/编译器都是 wasm 二进制，不靠宿主 spawn 的 native 工具 | 去掉宿主工具后 V1-V3 仍成立 |

诚实标注：
- **V1-V3 可能允许宿主 spawn 桥**（execve/wait4 → 宿主进程，文件仍落
  guest FS），V4 不允许；验收报告必须写清当前在哪一档。
- **编译器是最大不确定项**：c6 编译器目前是 native x86 二进制。若 c6
  不能自举到 wasm，V2/V4 需要先把 c6 编到 wasm，或明确改验收目标为
  “用 guest 内 wasm 工具链编译一个等价目标”（例如 wasm32-linux 的
  hello/BusyBox），不能假装 c6 已自举。
- repo 体量：pack 约 14 MiB、checkout 约 12 MiB；但构建产物可到几百 MB，
  内存 VFS 不够，V1 起必须落**块设备/持久文件系统**并设配额。
- `git` 本身依赖 zlib/openssl/libcurl/shell/脚本；先做最小
  `git clone`/`checkout` 子集或静态 git，不要把“装一个 git 包”当完成。
  `tombl/distro` 的 git 2.55.0 配方（MIT 构建脚本，git 本身 GPL-2.0）已经
  证明 wasm32-linux 静态 git 可行：zlib/curl/openssl 全静态，`NO_MMAP`、
  `NO_REGEX`、`NO_POSIX_GOODIES`、`NO_OPENSSL`，把 `run-command.c` 的
  fork 路径改成 `posix_spawn`，以及 `core.packedGitLimit` 约 1 GiB。
  关键依赖：**HTTPS clone 仍会 spawn `git-remote-https` 子进程**，所以
  V1 绕不开 clone/execve/wait4（或其等价宿主桥）；没有子进程模型时只能先
  做 `git init/add/commit`，不能宣称 clone 完成。
- 最终命令建议固定为（避免口径漂移）：
  ```
  uya-agent --tui
  # 在 guest 里：
  git clone https://github.com/c6lang/c6os.git /work/c6os
  cd /work/c6os
  make check-wasm-core   # 或 V2 明确选定的最小目标
  ```

## 6. 风险与明确不做

- **c6os 2 MiB 内核内存 + 跨内存拷贝**：通用程序的大 I/O/mmap 需要新的
  共享内存/零拷贝桥，不能只在现有 C6 scratch 上硬塞。
- **musl wasm32 依赖 atomics/bulk-memory/SjLj**：浏览器 COI 已具备；Node
  需 `--experimental-wasm-*` 或默认支持；SjLj 需要 V8 的 wasm EH。
- **号表/结构双栈**：翻译层是主要 bug 源，必须逐 syscall 做 native 对照。
- **无 fork COW/无 dlopen/无 ptrace/无真实信号**：不是 bug，是 wasm 平台
  边界；依赖这些的程序只能改源码（posix_spawn/静态链接）。
- **“通用”不是“任意二进制”**：只支持**有源码、可静态链接、不依赖
  fork/dlopen** 的程序；glibc 二进制/x86 ELF 不在范围。
- 不 vendor Linux 内核；`tombl/linux` 只作为 ABI/行为参考。第三方 musl
  端口与 distro 补丁按 MIT/原许可证保留出处。

## 7. 当前实现档位（2026-11-30 追加）

- `tools/wasm-git/build-git.sh` 已产出静态 `git.wasm`（2.55.0，`NO_CURL`），
  `check-git.mjs` 覆盖 `git --version` / init / add / commit / rev-parse，
  import 仅 `linux.syscall` 与 `linux.get_thread_area`。
- §5 的 **V1-V3 走显式 opt-in 的宿主 spawn 桥**：`linux-host.mjs` 的 syscall
  1000 让 wasm guest 发起 native `git` / `make`，路径（cwd、绝对路径参数、
  路径型环境变量）映射进 guest root；`check-bootstrap.mjs` 在一个 guest root
  会话里完成 clone → wasm git 解析 HEAD → make → 验证。这个档位依赖宿主
  native 二进制，**不是 V4**。
- V1 的 GitHub HTTPS 已在 2026-11-30 实测：经本机代理（`https_proxy`）
  `node tools/wasm-git/check-bootstrap.mjs --https --v1-only` 输出
  `PASS: V1 clone from https://github.com/c6lang/c6os.git (wasm guest ->
  host spawn bridge), HEAD=a2c50ac55a9914833d86f688993d93330ea71f4b`，rc=0。
  这次 clone 由 wasm guest 发起的宿主 spawn 桥执行 native git，**不是 V4
  纯 wasm**；默认不带 `--https` 时仍用 `file://` 本地入口以保持可离线复现。
- V4 的具体缺口：guest 内静态 curl/OpenSSL、真正的 `clone/execve/wait4/
  pipe2` 或 posix_spawn 桥、socket/getaddrinfo 网络链、wasm 化的 make 与
  编译器、持久块设备和配额；详见 `tools/wasm-git/README.md`。