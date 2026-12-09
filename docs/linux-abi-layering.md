# c6os Linux ABI 的实现分层（语义接口 / 架构实现 / 薄适配器）

本文说明 `linux.syscall(nr, a1..a6) -> i64` 这条原始入口下面的 **c6 语义接口**
与按架构的实现。ABI 的号、参数顺序、`-errno`、结构布局仍以
[`docs/c6os-linux-abi.md`](c6os-linux-abi.md) 和
`include/c6os-linux-abi/c6os_linux_abi.h` 为唯一来源；本文只讲**代码分层**。

## 1. 目标与形状

原始入口只有一条，但它的语义实现不该和“wasm 内核的 fd 表 / 宿主 `c6_wasm_*`
通道”绑死。于是把 ABI 表达成一份**有类型的语义操作表**，每个架构各实现一次，
**选择在链接期静态发生**：

```text
guest / 宿主桥
   │  linux.syscall(i64×7) -> i64                 ← 唯一的 wasm 导入面
   ▼
abi/wasm-linux/wasm_linux_abi.c6   linux_syscall()   ← 薄适配器
   │   1. nr 高 32 位非 0 -> -EINVAL（不截断）
   │   2. exit/exit_group -> 记账，返回 0（宿主抛 GuestExit）
   │   3. linux_abi_dispatch(nr, a1..a6)          ← 语义操作表
   │   4. 其余号 -> linux_abi_arch_extra()          ← 架构扩展
   ▼
abi/linux/linux_abi.c6   一次声明：类型、原型、分派表
   │   linux_abi_read/write/close/fstat/poll/lseek/ioctl/dup/dup2/dup3/
   │   nanosleep/getpid/gettid/fcntl/getcwd/gettimeofday/clock_gettime/
   │   openat/exit
   ▼
abi/<arch>/impl.c6       每个架构一份实现（链接期二选一）
   · abi/wasm-linux/impl.c6   c6os wasm 内核
   · abi/linux-x64/impl.c6    native x64（已落地，见 §6）
```

没有函数指针表、没有 vtables、没有运行时“按架构”分支：`linux_abi_dispatch()`
与 `linux_abi_arch_extra()` 是普通符号，由**链接进本次构建的** `impl.c6` 提供。
换架构只换参与链接的实现文件。

## 2. 语义操作与结果约定

`abi/linux/linux_abi.c6` 声明这些操作，参数有类型（`i32` fd、`i64` 偏移/长度、
`LinuxAbiPtr` 线性内存偏移，结构视图 `struct LinuxAbiStat` / `LinuxAbiTermios` /
`LinuxAbiTimespec` / `LinuxAbiTimeval` 等）：

| nr | 操作 | 结果 |
|---:|---|---|
| 0 / 1 | `linux_abi_read` / `linux_abi_write` | 字节数或 `-errno` |
| 3 | `linux_abi_close` | 0 或 `-errno` |
| 5 | `linux_abi_fstat` | 0，写 144 字节 `stat` |
| 7 | `linux_abi_poll` | ready 数 |
| 8 | `linux_abi_lseek` | 新偏移 |
| 16 | `linux_abi_ioctl` | 0，按 request 写 36 字节 termios / 8 字节 winsize |
| 32 / 33 / 292 | `linux_abi_dup` / `dup2` / `dup3` | 新 fd |
| 35 | `linux_abi_nanosleep` | 0 |
| 39 / 186 | `linux_abi_getpid` / `gettid` | pid/tid |
| 72 | `linux_abi_fcntl` | 命令相关值 |
| 79 | `linux_abi_getcwd` | 含结尾 NUL 的长度 |
| 96 | `linux_abi_gettimeofday` | 0，写 timeval/timezone |
| 228 | `linux_abi_clock_gettime` | 0，写 16 字节 timespec |
| 257 | `linux_abi_openat` | fd |
| 60 / 231 | `linux_abi_exit` | 0（只记账；宿主桥抛 `GuestExit`） |

结果统一用 `i64`：`>= 0` 成功，`-1..-4095` 是 `-errno`。c6 没有 `!error`
结果类型，负值约定与内核其余部分、legacy 入口一致，不需要额外适配。

分派表对“不归语义接口管”的号返回哨兵 `LINUX_ABI_NOT_MINE`（`-4096`，在
errno 区间之外），适配器据此继续走架构扩展。**未收录号仍是 `-ENOSYS`**，不会
因为多了一层而变成别的东西。

## 3. 为什么接口是 `.c6` 而不是 `.c6i`

c6 的声明式模块接口（`.c6i` + `--use-iface`）只由 **c6c 0.6.7** 支持；实测：

```sh
c6c -c --emit-iface=mod.c6i -o mod.o mod.c6     # c6c 0.6.7：可以，写出原型
c6c --use-iface -I. -run main.c6                 # c6c 0.6.7：可以
c6c --target=wasm32-unknown-unknown ...          # c6c 0.6.7：拒绝
#   error: 不认识的 --target=wasm32-unknown-unknown（只支持 x86-64 默认与 aarch64）
c6.bak --use-iface -I. -run main.c6              # c6 0.6.3：拒绝
#   tcc: error: invalid option -- '--use-iface'
```

c6os 的 wasm 内核**必须**用 c6 0.6.3（`/home/winger/.c6os/bin/c6.bak`）编
`--emit-llvm`，再由 clang 链到 wasm32；c6c 0.6.7 没有 wasm32 target。也就是说
`.c6i` 与 wasm 构建互斥。因此按任务约定回退到**普通 c6 声明模块**
（`abi/linux/linux_abi.c6`：原型 + C 风格分派表），shape 不变：
一份声明、每个架构一份实现、静态选择。

将来如果 c6c 支持 wasm32，`abi/linux/linux_abi.c6` 可以直接用
`--emit-iface` 生成 `.c6i`，调用方把 `#include` 换成 `import linux/linux_abi;`，
其余不变。

## 4. 为什么分派是 if 链而不是函数指针数组

`static const` 结构数组 + 函数指针在 c6 0.6.3 的 wasm32 后端上**初始化不可靠**：
实测一个两元素表，第二项的 `nr` 读回 0、`fn` 指错，`g_ops[1].fn(21)` 给出第一项
的结果。if 链是同一张表的 C 写法，在 c6 0.6.3（wasm）与 c6c 0.6.7（native）
上都可靠；它仍然是静态的、无 vtable 的。

## 5. 不变量

- **号/结构不变**：接口不新增、不改写 x86_64 号；结构视图与
  `c6os_linux_abi.h` 逐字节一致，并由 `sizeof` 断言（负数组长度）钉死。
- **行为不变**：语义操作把参数还原成 ABI 的 7 个 `i64` 字交给既有的
  `wasm_syscall()`；指针参数保留原始字（不做 32 位截断），所以
  `-EINVAL`/`-EFAULT`/`-ENOSYS` 边界、`count==0` 的 read/write、`exit` 记账都
  与分层前逐字相同。
- **legacy 不混用**：`wasm_syscall()`/`lx_syscall_wasm()` 仍服务旧 guest；
  语义接口只覆盖规范入口。socket/信号/路径/进程状态等规范号暂时留在
  `impl.c6` 的架构扩展里，号表仍由 `wasm_linux_abi.c6` 的拒绝表把关。

## 6. native x64 实现（已落地）

`abi/linux-x64/impl.c6` 已实现与 wasm 版同形的四件事：

1. **同一组 `linux_abi_*` 符号**：语义操作（read/write/close/fstat/poll/lseek/
   ioctl/dup/dup2/dup3/nanosleep/getpid/gettid/fcntl/getcwd/gettimeofday/
   clock_gettime/openat）用裸 `syscall` 指令直发宿主内核，参数/返回仍是 `-errno`；
2. **结构直写**：`fstat`/`ioctl`/`gettimeofday`/`clock_gettime` 直接写调用方
   的 x64 内核缓冲，不走 wasm 的 scratch 桥，指针是真实宿主指针；
3. **`linux_abi_exit` 真正退出**：发 `exit_group(231)` 结束进程，不只记账
  （native 没有宿主桥可抛 sentinel）；入口 `linux_syscall()` 与 wasm 适配器
   同构（高 32 位 `-EINVAL`、exit 真退出、`NOT_MINE` 转架构扩展）；
4. **Makefile 静态选择**：`make native-x64-linux-abi-test` 选
   `abi/linux-x64/impl.c6`（逐 TU `c6c -c` + 系统 `cc` 链 glibc），wasm 链
   `make check-wasm-linux-abi` 仍选 `abi/wasm-linux/impl.c6`，两条链互不干扰。
   验收 `tests/t_linux_abi_x64.c6` 打真实宿主内核（39 条断言全过）。

### 仍缺（工具链限制，不是语义缺失）

c6c 0.6.7 的多参数内联汇编落位不可靠（多行模板/`mov` 语句/register 变量
给 r10/r8/r9 传第 4~6 参数均实测失败），故 native 实现只发 ≤3 参数的 syscall：

- 带第 4+ 参数的号（rt_sigaction 13、rt_sigprocmask 14、newfstatat 262、
  faccessat2 439、renameat 264、renameat2 316、readlinkat 267、statx 332、
  rseq 334、prlimit64 302、clock_nanosleep 230、sendto/recvfrom/setsockopt/
  getsockopt 44/45/54/55 等）在 `linux_abi_arch_extra` 里如实回 `-ENOSYS`，
  明确缺口，不伪造成功；
- `openat(257)` 的 mode 是第 4 参数：AT_FDCWD/绝对路径走 `open(2)` 形态
  （mode 落 rdx，裸 syscall 精确）；其余 dirfd 相对路径走 libc `openat`
  包装，errno 经 `__errno_location` 映射回 `-errno`；
- `exit(60)` 与 `exit_group(231)` 在 native 上同走 exit_group（整进程退出）。