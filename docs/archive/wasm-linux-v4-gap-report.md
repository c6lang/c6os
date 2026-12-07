> **已归档（2026-12-07）**：本文件描述的是wasm-linux V4 缺口滚动报告，现行文档是 [docs/wasm-linux-abi-coverage.md](../wasm-linux-abi-coverage.md)。

# wasm-linux V4 现状与未覆盖 ABI 缺口（滚动报告）

> 口径：V4 = guest 内纯 wasm、宿主 `hostExec` 关闭。功能等价指 Alpine 程序
> **重编为 wasm32-linux** 后的行为等价，不是运行未重编的 x86-64 二进制。
> 本报告只记录已独立验收的事实；未完成项一律不写入“已支持”。

## 1. 已独立验收的能力（截至本轮）

| 能力 | 验收命令 | 结果 |
|---|---|---|
| Asyncify `linux.fork` + guest VFS `execve` + `wait4` | `node tools/wasm-linux/check-fork.mjs` | `PASS: wasm-linux fork/execve/wait4` |
| 真实 `pipe2`、AF_UNIX `socketpair`（双向、EOF、EPIPE、fork 继承） | `node tools/wasm-linux/check-socket.mjs` | `PASS: wasm-linux AF_UNIX socketpair` |
| 真实匿名 `mmap`/`munmap`、`brk` | 全套回归 | PASS |
| 真实信号投递：`rt_sigaction`/`rt_sigprocmask`/`kill`/`tkill`/`tgkill`，构造 siginfo/ucontext，调用 guest handler，阻塞后补投，fork 继承，SIG_IGN/SIG_DFL | `node tools/wasm-linux/check-signal.mjs` | `PASS: wasm-linux signal delivery` |
| GNU make 4.4.1 在 guest 内通过 `/bin/sh`（BusyBox ash）执行真实配方 | `node tools/wasm-linux/check-make-recipe.mjs` | `PASS: wasm-linux make recipe via sh` |
| guest 内 `git clone file:///src /clone` → `make` → 宿主校验，全部纯 wasm | `node tools/wasm-v4/check-v4.mjs` | `PASS: ... hostExec=disabled` |
| guest c6 真编译：`-c` → ELF64 ET_REL、`-ar` → archive | `node tools/wasm-c6-compat/check-c6-compile.mjs` | `PASS: wasm-c6 compiles C inside wasm-linux` |
| guest c6 `--emit-llvm` 产出真实 LLVM IR（x86_64 / wasm32 triple） | `node tools/wasm-c6-compat/check-c6-ir.mjs` | `PASS: wasm-c6 emits genuine LLVM IR inside wasm-linux` |
| guest IR→wasm 写出器：真实 `.ll` → 合法 wasm，`main()=42/12/4/8`（globals/i64/真实函数指针 `call_indirect`/ctor），`phi`/`ptrtoint`/`switch` 负例 rc=3 | `node tools/wasm-c6-compat/check-ll-link.mjs` | `PASS: guest LLVM IR -> wasm linker inside wasm-linux` |
| 两个真实 c6os IR 模块（38.9 KB / 12.8 KB）在 guest 内翻译为合法 wasm（8.3 KB / 2.6 KB），导出函数与 IR oracle 一致，unsupported 计数 0 | `node tools/wasm-c6-compat/check-c6os-ir.mjs` | `PASS: real c6os LLVM IR translated inside wasm-linux` |
| AF_INET UDP loopback：bind/端口冲突、双向 datagram、`sockaddr_in`、EAGAIN/ECONNREFUSED/EPIPE/EOF、ppoll 就绪 | `node tools/wasm-linux/check-inet.mjs` | `PASS: wasm-linux AF_INET check` |
| coreutils 9.5 常用命令 `echo cat ls mkdir rm cp mv printf test` 在 guest VFS 中字节精确、退出码正确 | `tools/wasm-alpine-v4/build-subset.sh` | `PASS: coreutils 9.5 echo cat ls mkdir rm cp mv printf test build and run under linux-host.mjs` |
| guest 结构验证器：接受 guest 产出 wasm，拒绝 bad magic/截断 LEB/function-code 计数不符等 7 类畸形输入 | `node tools/wasm-c6-compat/check-wasm-validate.mjs` | `PASS: guest-side wasm structural validator inside wasm-linux` |
| coreutils echo/cat/ls、BusyBox ash、bash 5.2.26 有界重编 | `build-subset.sh`、`build-bash.sh` | 摘要校验、import 仅 `linux.*`；bash `-c` 输出正确但退出时有函数指针签名 trap（已文档化） |

## 2. 明确未覆盖 / 有界能力

- **线程与 futex**：`clone`/`clone3` 为诚实 `-ENOSYS`；`set_tid_address`、
  `set_robust_list`、`sched_yield` 是写侧 stub，不得计入支持。wasm 单地址
  空间无 COW fork，进程快照是整内存拷贝。
- **信号边界**：投递只在 syscall 边界发生；无进程组/会话/控制终端、
  `sigaltstack`/`rt_sigsuspend`/`rt_sigpending`/`signalfd4` 缺失，ucontext
  寄存器为零。原始 `rt_sigaction` 无法表达函数表索引 1，需用专用
  `linux.sigaction` import。
- **PTY/作业控制**：PTY 核心已真实实现（`check-pty.mjs`：master/slave 双向
  字节队列、ECHO/ICANON、60B termios、8B winsize、EOF/EPIPE、非 TTY `-ENOTTY`）；
  但 `/dev/pts` 节点、`ptsname`、控制终端、进程组、session leader、fg/bg
  作业控制仍未实现，不得称支持完整交互 shell。
- **网络**：AF_UNIX `socketpair` 与 AF_INET UDP loopback 已真实实现（后者
  支持 bind/端口冲突、双向 datagram、`sockaddr_in`、EAGAIN/ECONNREFUSED/
  EPIPE/EOF、ppoll 就绪）；SOCK_STREAM/TCP、`sendmsg`/`recvmsg`、socket
  options、AF_INET6、非 loopback 路由与 DNS `getaddrinfo` 仍缺，HTTPS
  clone 未验证。
- **动态加载**：musl wasm32 无动态加载器，`dlopen`/`dlsym` 不适用；全部静态链接。
- **64 位指针 ABI**：guest 为 ILP32 wasm32；x86 ELF、c6c 64 位 syscall 参数截断
  不在支持范围。
- **VFS/持久化**：guest `/` 是宿主目录的 chroot 式视图；无 inode/真实权限/
  块设备/配额。`statx` 故意 `-ENOSYS` 以保留 musl 回退。
- **工具链闭环**：尚无 wasmized clang/LLD；guest IR→wasm 是受限原型，已覆盖
  globals/i64/真实函数指针 `call_indirect`/ctor/字符串池 globals/alias/
  `llvm.memset`/后向分支，并已真实翻译两个 c6os TU（`wasm_core_main.ll`、
  `tick.ll`）；其余 3 个 TU、多索引 GEP、aggregate load/store 等尚未逐项验收。
  guest 结构验证器只做结构检查，不是完整 spec validator。完整
  `make check-wasm-core` 在 guest 内未跑通，因此**目标尚未完成**。

## 3. 完成判据（不可降级）

只有以下条件同时成立才可把目标标记为完成：

1. `make check-wasm-core` 在 guest 内以 `hostExec` 关闭完整退出 0；
2. `build/wasm-core/c6os.wasm` 由 guest 编译器与 guest 链接器产出，且被
   guest 侧验证器消费；
3. `check-fork`/`check-socket`/`check-signal`/`check-make-recipe`/
   `check-v4`/`check-git`/`check-bootstrap`/`check-wasm-secrets` 全绿；
4. 本报告第 2 节逐项保留真实边界，未把 stub 冒充支持。
