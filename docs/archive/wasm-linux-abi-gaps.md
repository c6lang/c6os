> **已归档（2026-12-07）**：本文件描述的是wasm-linux 通用程序 ABI 缺口（L1/L2）的手写施工报告，现行文档是 [docs/wasm-linux-abi-coverage.md](../wasm-linux-abi-coverage.md)。

# wasm-linux 通用程序 ABI 缺口（L1/L2 施工报告）
> 2026-11-30 快照。可重复数字见 `docs/wasm-linux-abi-coverage.md`（由
> `node tools/wasm-abi/coverage.mjs` 生成）：`coverage: implemented=27
> stub=2 missing=304 total=333`；29 个分支里 2 个是 no-op stub
> （`rt_sigaction`/`rt_sigprocmask`）。
## 0. 先纠正三个前提
1. **guest 是 asm-generic 号**（read=63、exit=93、socket=198、ppoll=73），c6os
   内部是 x86-64 号（read=0、exit=60、socket=41、poll=7）。两套号必须逐项翻译，
   不能按“名字相同”直接透传。
2. **c6os 现网号本身有漂移**：`wasm_abi.h` 的 send/recv/sendto/recvfrom 是
   44/45/46/47（私有号），Linux x86-64 是 sendto=44、recvfrom=45、sendmsg=46、
   recvmsg=47；`linux_abi.h` 又写 send=64/recv=65。生成文档已列出漂移警告；L1
   桥接层不要复用这四个数。
3. **musl wasm32 不走 c6os 以为的路**：brk 用 `__builtin_wasm_memory_grow`
   （`src/linux/brk.c`），`poll`→`ppoll`，`send`/`recv`→`sendto`/`recvfrom`，
   `dup2`→`dup3`；stdio 的 `fstat` 先试 `statx`、失败才回落 `fstat`/`fstatat`。
   所以 `brk`/`dup2`/`poll`/`send`/`recv` 是“已实现但对 musl 是死分支”。
## 1. 分层 top gaps
### 1.1 hello（L0/L1）
缺 `wasm_get_args`(245)、`set_thread_area`(244)、`set_tid_address`(96)、
`exit_group`(94)。`write`/`exit` 已有，但 musl 的 `exit()` 先发 `exit_group`，
失败后循环 `exit`；`__init_tp` 要求 `set_thread_area` 返回 0，否则 TLS/线程
初始化失败。宿主还必须导出 `linux.get_thread_area` 这个 **wasm import**
（不是 syscall）。
### 1.2 coreutils / BusyBox 单进程（L2）
缺 `fstatat`(79)、`statx`(291)、`getdents64`(61)、`mkdirat`(34)、`unlinkat`(35)、
`renameat`(38)、`readlinkat`(78)、`utimensat`(88)、`faccessat`(48)、`ppoll`(73)、
`getrandom`(278)、`uname`(160)、`prlimit64`(261)。`statx` 必须**返回 ENOSYS**
才会触发 musl 的 `fstat`/`fstatat` 回落；返回 0 或乱填会静默破坏 `ls`/`stat`。
`struct kstat`（104 B）与 c6os `WasmStat`（144 B）不能互抄；`fstatat` 在 x86-64
名是 `newfstatat`(262)。BusyBox 的 ash 管道/子进程仍受 fork 限制，先验收单进程
applet。
### 1.3 curl 客户端（L3）
网络分支 `socket/connect/sendto/recvfrom/getsockopt` 已在；缺
`getsockname/getpeername/setsockopt/shutdown/sendmsg/recvmsg` 和 `ppoll` 超时。
DNS 没有 syscall：把 `/etc/resolv.conf`、`/etc/hosts` 放进宿主 VFS 让 musl 自己
解析，或在 `getaddrinfo` 层接宿主解析器。TLS 必须编译进程序（OpenSSL/mbedTLS），
依赖 `getrandom`、`clock_gettime64`、证书文件的 `openat/fstat`；musl wasm32 没有
mmap，大缓冲走 mallocng 的 sbrk。
### 1.4 posix_spawn（L4）
musl wasm32 编掉了 `fork`/`vfork`/`_Fork`；`posix_spawn` 走
`__clone(child, stack, CLONE_VM|CLONE_VFORK|SIGCHLD, &args)`，再在子侧 `execve`。
wasm32 的 `clone`(220) 签名是 `(entry, args, flags, parent_tid, child_tid, tls)`，
不是 Linux 的 `(flags, stack, ...)`。宿主需要“共享线性内存的 wasm worker + 函数
入口 + 模块替换（execve）+ fd 继承”，并补 `pipe2/dup3/fcntl/close/wait4/waitid`。
明确不是 COW fork，不能依赖父进程内存快照。
### 1.5 pthread / futex（L5）
musl wasm32 用 shared memory/atomics，`clone` 仍是 L4 的宿主入口；需要
`futex`(98)/`futex_time64`(422)、`set_robust_list`(99)、`get_robust_list`(100)、
`rseq`(293) 的宿主实现或稳定 stub，以及 `wasm_sem_*`(246-252) 的命名信号量桥。
浏览器侧要 COI + SAB，Node 侧要 worker/SharedArrayBuffer；无原生线程时只能退化
为协作调度。
### 1.6 C++ / dlopen（L6）
`arch/wasm32/reloc.h` 没有动态加载器（`CRTJMP` 是 trap），静态链接是唯一路径；
`dlopen/dlsym` 只能返 ENOSYS。libc++/libstdc++ 还要 wasm EH 或 SjLj、TLS、异常
展开；`sigaltstack`/`rt_sig*` 没有真实信号，只能协作中断。`/proc` 只在
`/proc/self/fd` 级别给最小视图。
## 2. L1 先实现的 15 个 syscall（按依赖序）
| # | syscall | asm nr | 结构/语义 | 宿主能力 |
|---|---|---|---|---|
| 1 | `wasm_get_args` | 245 | `wasm_process_args`（64 KiB×4） | 写 argv/env 到 guest 内存 |
| 2 | `set_thread_area` | 244 | wasm `__tls_base`；成功返 0 | 另导出 `linux.get_thread_area` |
| 3 | `set_tid_address` | 96 | 存指针、返 tid | 任务 id 分配 |
| 4 | `write` | 64 | 线性内存 buf + fd 表路由 | console/文件/socket 跨内存拷贝 |
| 5 | `exit` | 93 | 退出码 | 终止 wasm 任务 |
| 6 | `exit_group` | 94 | 单进程等价 exit | 终止整个实例 |
| 7 | `read` | 63 | fd 0/tty/file/socket；EAGAIN | console 读 + 输入注入 |
| 8 | `openat` | 56 | dirfd、C 路径、flags/mode | VFS 解析 + fd 分配 |
| 9 | `close` | 57 | 描述符/对象引用计数 | 关宿主 fd |
| 10 | `fstat` | 80 | **kstat 104 B**，不是 WasmStat 144 B | VFS stat 填充 |
| 11 | `lseek` | 62 | 64 位 off、SEEK_* | 宿主文件偏移 |
| 12 | `clock_gettime64` | 403 | 16 B timespec；留 113 的 8 B 回落 | 宿主单调/实时时钟 |
| 13 | `gettimeofday` | 169 | 16 B timeval | 同上 |
| 14 | `nanosleep`/`clock_nanosleep_time64` | 101/407 | 8 B ts32 与 16 B 分开处理 | 虚拟时钟/协作让出 |
| 15 | `ppoll` | 73 | pollfd 8 B + timespec | fd 表 → 宿主 poll |
同批零成本：`rt_sigaction`/`rt_sigprocmask` 返 0、`getpid`/`gettid`、`ioctl`、
`fcntl`、`dup`/`dup3`、`getcwd`。先让 hello；再把 8-15 接成文件/时间最小闭环。
## 3. 号表/结构双栈的翻译风险
- **名字 coverage 不等于 ABI 正确**：implemented 只看分支名；`write` 存在不代表
  `fstat` 的 144 B 布局对。
- **time64 优先**：musl 的 `clock_gettime` 先发 403（16 B），`clock_nanosleep`
  先发 407，`ppoll` 先发 414；不要只实现 x86-64 的 228/230/271，也不要把 16 B
  写进 guest 的 8 B `long[2]`。
- **statx 回落**：291 未实现时必须 ENOSYS；`fstatat`(79)/`newfstatat`(262) 同名
  不同号；`getdents64` 的 dirent 布局要逐字段填。
- **结构差异**：`kstat` 104 B vs `WasmStat` 144 B；`statx` 256 B；`timespec`/
  `timeval` 16 B（相同）；`pollfd` 8 B（相同）；`termios` 60 B（同尺寸，但要校验
  NCCS/偏移）；`sockaddr_in` 16 B（相同）；`iovec`/`msghdr` 指针宽度不同（wasm32
  4 B），`sendmsg/recvmsg` 必须重排。
- **入口双栈**：uya-agent 保持 `env.uya_wasm_syscall`；通用 guest 导入
  `linux.syscall`。两个宿主入口共用 `wasm_syscall()` 内核实现，翻译层单独放，
  回归以 `check-wasm-core/load/uya-live` 不变为准。
- **返回约定**：两者都是 `-errno`；未实现必须 ENOSYS，禁止“成功但空操作”
  （会掐断 musl 的回落链）。
## 4. 明确不支持（不是待办）
- fork 的 COW 语义、依赖父进程内存继承的程序；
- `dlopen`/`dlsym`/动态链接、x86-64 ELF、glibc 二进制；
- `ptrace`、真实 POSIX signal/信号栈、`/proc/<pid>` 全量视图；
- 原生 mmap/mprotect/mremap（wasm 线性内存用 `memory.grow`）；
- “任意二进制”：只支持有源码、可静态链接、不依赖 fork/dlopen 的程序。