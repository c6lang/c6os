# wasm-linux ABI 覆盖率提升设计

> 本文不是生成文件（和 `docs/wasm-linux-abi-coverage.md` 不同），是设计文档。文里每个数字都是本机实测，复现命令见各节末尾与 §8；估算值都标了「估计」。
> 配套原型：`tools/wasm-linux-abi/coverage-matrix.mjs`（新文件，**没有接进 CI**）。它同时是 §2/§3/§4 的测量工具。

## 0. 结论（一页）

1. **ABI 面已经能数清了**：`linux_syscall()` 今天面对 x86-64 的 363 个号，分三桶 —— 处理 78、明确拒绝 12、走到末尾 `-ENOSYS` 273（§1）。
2. **今天真正被验证的不到一半**：78 个处理号里，66 个既有成功路径也有错误路径的断言，**12 个只证明过"能返回成功"**（`getuid`/`getppid`/`exit`/`umask` 一类，§2.3）；反方向"只测过错误、从没成功过"的号现在是 0 个。
3. **真实工作负载的覆盖面比 gate 窄得多**：50 条真实 shell 命令（页面同一套栈）只打到 **27 个号**，78 个处理号里有 **52 个一次都没被碰到**（§2.5）。缺口不在探针写法，在**guest 的 applet 面**：页面里的 BusyBox 只有 **48 个 applet**，`alpine:3.22` 镜像有 **304 个**（§4.3）。
4. **`alpine:3.22` 的 `/bin/busybox` 今天提不上来**：808,712 B、ET_DYN、`e_entry=0x6ed1`、**无 `.symtab`**、只有 397 条 `.dynsym` —— 正是 `docs/x64lang-dynamic-linking.md` 记的那个 stripped-entry 缺口。所以镜像只能当「语料与事实来源」，不能当「被测 guest 本体」（§4.2）。
5. **行/分支覆盖率没有现成工具，但有便宜的诚实替代**：`c6c` 的 80 行 `--help` 里没有任何插桩/覆盖率开关；不过内核构建的中间产物是 LLVM IR（`build/wasm-core/**/*.ll`），本机有 `opt`/`llvm-cov`（LLVM 19.1.4）。实测：对 6 个 `.ll` 跑 `sancov-module` 得到 **227 个基本块哨兵**，插桩内核 578,175 B，**行为与原件逐条一致**（66/12/0/0），探针语料命中 **130/227**（§3.2）。

要做三件事（§7）：**P0** 把 12 个「只测过成功」的号变成显式允许清单 + 建一条按号枚举的错误路径 gate；**P0** 把 50 条页面命令固化成 baseline；**P1** 扩大 guest applet 面（48 → 目标 ≥ 120）后用同一套语料把 52 个零命中号打下来。

## 1. ABI 面清单：三个桶

### 1.1 判定方法

号表取 `tools/wasm-abi/coverage.mjs` 里的 `X86_64_RAW`（x86-64 363 个号，含 424–450 的新号），判定来自源码本身，不靠注释猜：

- 用**括号配平**取 `linux_syscall()` 每个 `if (sysnr == N)` 分支体的完整范围（不是固定字符窗，早期版本按 600 字符扫会跨到下一个分支）；
- 分支体里挑「实际调用的实现」：优先 `c6_wasm_*`，其次 `lx_*`，再次 `wasm_syscall()`，最后才是校验 helper；
- 12 个拒绝号从 `lx_reject_nr()` 读，18 个转发号从 `lx_forward_nr()` 读；
- 剩下的号如果既没有分支也不在两张表里 → 落到函数尾 `return -WASM_ENOSYS`，记为「未知」。

复现：`node tools/wasm-linux-abi/coverage-matrix.mjs --json | jq .counts`

### 1.2 桶一：处理（78）

`{handled: 78}`。其中 18 个是**纯转发**（`lx_forward_nr()`：0/1/3/5/7/8/16/17/32/33/35/39/72/96/186/228/257/292，原样交给 `wasm_syscall()`），其余 60 个在 `wasm_linux_abi.c6` 里有自己的 x64 语义实现（路径校验、跨内存拷贝、NUL 结尾、结构布局转换）。

| nr | 名字 | 实现点 | 今天证明到 |
|---:|---|---|---|
| 0 | `read` | `wasm_syscall() @1149` | 成功 + EFAULT/EBADF |
| 1 | `write` | `wasm_syscall() @1137` | 成功 + EFAULT/EBADF |
| 2 | `open` | `c6_wasm_fs_open()` | 成功 + EFAULT |
| 3 | `close` | `wasm_syscall() @1341` | 成功 + EBADF |
| 4 | `stat` | `lx_stat()` | 成功 + EFAULT |
| 5 | `fstat` | `wasm_syscall() @1523` | 成功 + EFAULT/EBADF |
| 7 | `poll` | `wasm_syscall() @1441` | 成功 + EFAULT |
| 8 | `lseek` | `wasm_syscall() @1543` | 成功 + EBADF |
| 13 | `rt_sigaction` | `lx_rt_sigaction()` | 成功 + EFAULT |
| 14 | `rt_sigprocmask` | `lx_rt_sigprocmask()` | 成功 + EFAULT |
| 16 | `ioctl` | `wasm_syscall() @1224` | 成功 + EFAULT/EBADF |
| 17 | `pread64` | `wasm_syscall() @1162` | 成功 + EFAULT/EBADF |
| 21 | `access` | `lx_faccessat2()` | 成功 + EFAULT |
| 22 | `pipe` | `wasm_pipe2()` | 成功 + EFAULT |
| 28 | `madvise` | `lx_madvise()` | 成功 + EFAULT |
| 32 | `dup` | `wasm_syscall() @1188` | 成功 + EBADF |
| 33 | `dup2` | `wasm_syscall() @1200` | 成功 + EBADF |
| 35 | `nanosleep` | `wasm_syscall() @1594` | 成功 + EFAULT |
| 39 | `getpid` | `wasm_syscall() @1649` | **只有成功** |
| 41 | `socket` | `lx_socket_call()` | **只有成功** |
| 42 | `connect` | `lx_socket_call()` | 成功 + EFAULT/EBADF |
| 44 | `sendto` | `lx_socket_call()` | 成功 + EFAULT/EBADF |
| 45 | `recvfrom` | `lx_socket_call()` | 成功 + EFAULT/EBADF |
| 54 | `setsockopt` | `lx_socket_call()` | 成功 + EFAULT/EBADF |
| 55 | `getsockopt` | `lx_socket_call()` | 成功 + EFAULT/EBADF |
| 60 | `exit` | `return 0` | **只有成功** |
| 62 | `kill` | `lx_kill()` | 成功 + ESRCH |
| 63 | `uname` | `lx_uname()` | 成功 + EFAULT |
| 72 | `fcntl` | `wasm_syscall() @1303` | 成功 + EBADF |
| 79 | `getcwd` | `c6_wasm_fs_getcwd()` | 成功 + EFAULT |
| 80 | `chdir` | `lx_chdir_call()` | 成功 + EFAULT |
| 81 | `fchdir` | `lx_fchdir_call()` | 成功 + EBADF |
| 82 | `rename` | `lx_renameat_call()` | 成功 + EFAULT |
| 83 | `mkdir` | `lx_mkdir()` | 成功 + EFAULT |
| 87 | `unlink` | `lx_unlinkat_call()` | 成功 + EFAULT |
| 88 | `symlink` | `lx_symlinkat_call()` | 成功 + EFAULT |
| 90 | `chmod` | `lx_chmod_call()` | 成功 + EFAULT |
| 91 | `fchmod` | `lx_fchmod_call()` | 成功 + EBADF |
| 95 | `umask` | `lx_umask_call()` | **只有成功** |
| 96 | `gettimeofday` | `wasm_syscall() @1574` | 成功 + EFAULT |
| 102 | `getuid` | `return 0` | **只有成功** |
| 104 | `getgid` | `return 0` | **只有成功** |
| 107 | `geteuid` | `return 0` | **只有成功** |
| 108 | `getegid` | `return 0` | **只有成功** |
| 110 | `getppid` | `return 0` | **只有成功** |
| 111 | `getpgrp` | `lx_slot_pgrp()` | **只有成功** |
| 115 | `getgroups` | `lx_getgroups()` | 成功 + EFAULT |
| 118 | `getresuid` | `lx_getresid()` | 成功 + EFAULT |
| 120 | `getresgid` | `lx_getresid()` | 成功 + EFAULT |
| 137 | `statfs` | `lx_statfs_call()` | 成功 + EFAULT |
| 138 | `fstatfs` | `lx_fstatfs_call()` | 成功 + EFAULT |
| 157 | `prctl` | `lx_prctl()` | 成功 + EINVAL |
| 160 | `setrlimit` | `lx_rlimit_set()` | 成功 + EFAULT |
| 186 | `gettid` | `wasm_syscall() @1649` | **只有成功** |
| 200 | `tkill` | `lx_tkill()` | 成功 + ESRCH |
| 204 | `sched_getaffinity` | `lx_sched_getaffinity()` | 成功 + EFAULT |
| 217 | `getdents64` | `lx_getdents64()` | 成功 + EFAULT |
| 218 | `set_tid_address` | `lx_set_tid_address()` | 成功 + EFAULT |
| 228 | `clock_gettime` | `wasm_syscall() @1556` | 成功 + EFAULT |
| 230 | `clock_nanosleep` | `lx_clock_nanosleep()` | 成功 + EFAULT |
| 231 | `exit_group` | `return 0` | **只有成功** |
| 234 | `tgkill` | `lx_tgkill()` | 成功 + ESRCH |
| 257 | `openat` | `wasm_syscall() @1322` | 成功 + EFAULT |
| 262 | `newfstatat` | `lx_newfstatat()` | 成功 + EFAULT |
| 263 | `unlinkat` | `lx_unlinkat_call()` | 成功 + EFAULT |
| 264 | `renameat` | `lx_renameat_call()` | 成功 + EFAULT |
| 266 | `symlinkat` | `lx_symlinkat_call()` | 成功 + EFAULT |
| 267 | `readlinkat` | `c6_wasm_fs_readlinkat()` | 成功 + EFAULT |
| 268 | `fchmodat` | `lx_chmod_call()` | 成功 + EFAULT |
| 273 | `set_robust_list` | `lx_set_robust_list()` | 成功 + EFAULT |
| 292 | `dup3` | `wasm_syscall() @1200` | 成功 + EBADF |
| 293 | `pipe2` | `wasm_pipe2()` | 成功 + EFAULT |
| 302 | `prlimit64` | `lx_prlimit64()` | 成功 + EFAULT |
| 316 | `renameat2` | `lx_renameat_call()` | 成功 + EFAULT |
| 318 | `getrandom` | `lx_getrandom()` | 成功 + EFAULT |
| 332 | `statx` | `lx_statx_call()` | 成功 + EFAULT |
| 334 | `rseq` | `lx_rseq()` | 成功 + EFAULT |
| 439 | `faccessat2` | `lx_faccessat2()` | 成功 + EFAULT |

"今天证明到"这一列是 §2 的实测结果原样摘过来的，不是从代码推的。

### 1.3 桶二：明确拒绝（12）

`lx_reject_nr()` 里的 12 个号全部返回 `-WASM_ENOSYS`（实测 12/12 = `-38`），源码里带解释性注释，拒绝本身是**规范要求**：

| nr | 名字 | 源码注释（`abi/wasm-linux/wasm_linux_abi.c6:2090`） |
|---:|---|---|
| 12 | `brk` | `brk：内核 brk 是内核堆` |
| 43 | `accept` | socket 族，只支持客户端 TCP 子集 |
| 46 | `sendmsg` | *有意*留上一层：只有持有软 MMU 的 guest 运行时能翻译 `msghdr`/`iovec` |
| 47 | `recvmsg` | 同上，gather/scatter 后按 44/45 重入 |
| 48 | `shutdown` | 没有跨内存指针拷贝语义 |
| 49 | `bind` | 同上 |
| 50 | `listen` | 同上 |
| 51 | `getsockname` | 同上 |
| 52 | `getpeername` | 同上 |
| 53 | `socketpair` | 同上（页面由 `socketpair.patch` 在运行时就地处理） |
| 288 | `accept4` | 同 socket 族 |
| 299 | `recvmmsg` | 同 socket 族 |

这 12 个号必须**一直**是 `-ENOSYS`。§5.5 给它们一条防回退断言：一旦有人"顺手实现"，gate 要红。

### 1.4 桶三：未知（273）

既没有分支、也不在两张表里，运行到 `linux_syscall()` 末尾 `return -WASM_ENOSYS`。实测这 273 个号每个都真跑了一次，**285 = 273 + 12 个号全部回 `-38`**（`enosys-proven=285`）。

口径差异说明：`docs/wasm-linux-abi-coverage.md` 的「implemented 30 / stub 2 / missing 302 / total 334」是按 **musl/asm-generic 名字**统计的**实现状态**；本文的 78/12/273 是按 **x86-64 号**统计的**规范入口行为**。两者不矛盾：前者问"这个功能有没有"，后者问"这个号打过来会发生什么"。78 里面包含 18 个转发号，转发号在 musl 口径下算"legacy 已实现"，这正是两个表数字对不上的原因。

### 1.5 三桶之外：页面在 `linux_syscall` 之上自己接的号

页面链路里 adapter 有一层软 MMU / 进程层，`clone`/`fork`/`execve`/`wait4`/`mmap` 这类号由 guest 运行时的专用宿主导入处理，**根本不会进 `linux_syscall`**。实测证据：50 条页面命令的 `stats().syscalls` 里出现了 `bind(49)`（页面 adapter 自己答的），而 ABI 对这个号是明确拒绝。所以：

> 统计 ABI 覆盖率时不能拿 `stats().syscalls` 直接当"ABI 面覆盖率"，要先减掉这一层。原型里的 `reached-but-not-in-ABI` 那一行就是干这个的（本次语料只有 `49:bind` 一个）。

## 2. 今天到底覆盖了多少（实测矩阵）

### 2.1 探针设计

对每个号发最多 6 条探针，每条探针一个**全新内核实例**：

| 探针 | 参数 | 想证明什么 |
|---|---|---|
| `ok` | 合法参数（fd 9 = 已打开的 `/etc/passwd`，fd 10 = `socket(AF_INET,SOCK_STREAM)`） | 成功路径可达 |
| `null` | 指针参数 = 0 | `-EFAULT` |
| `wild` | 指针 = 0x1000（`< WASM_GUEST_BASE 0x180000`） | `-EFAULT` |
| `high` | 指针 = `WASM_MEM_LIMIT` 之外 | `-EFAULT` |
| `badfd` | fd = 254（表内但空）/ 越界 | `-EBADF` |
| `huge` | 标量塞 `0x7fffffff` | 至少一个非 `-ENOSYS` 的 errno |

为什么每条探针要新实例：`close(9)`、`dup2(9,1)`、`dup3(9,1)` 会改 fd 行，共用一个实例会把后面的号污染成假 `EBADF`（早期版本就这么把 `fstat` 误报成 "errno-only"）。调用总数 = 363 个号各 1 条 `ok` + 78 个处理号各 1–5 条附加探针 = **620 次**，每次一个实例，一共 **433–438 ms**，即约 0.7 ms/次，代价可以忽略。

Setup 不能省：先 `wasm_proc_alloc(100,0,0)` + `wasm_proc_set_ids` + `wasm_proc_select`，再真调 `open("/etc/passwd")`（得到 fd 9）和 `socket(AF_INET,SOCK_STREAM)`（fd 10）。不做 setup，`kill` 只会回 `ESRCH`、`fstat` 只会回 `EBADF`，矩阵会把"宿主没准备"误报成"内核不支持"——这和把覆盖率做假是同一种错误。

### 2.2 结果

```
inventory: handled=78 rejected=12 unknown=273 total=363
probes=620  wall=433ms
success+errno=66   success-only=12   errno-only=0   zero-hit=0   enosys-proven=285
```

- **66/78（84.6%）** 的号同时被证明有成功路径与至少一条错误路径。
- **12/78** 只有成功路径（§2.3 允许清单）。
- **0/78** 是"只测过错误、成功不可达"——即没有"实现了一半"的号。这一项是**每轮都要盯**的数：它一旦非 0，说明某个号的成功路径被改坏了。
- **0/78** 零命中（探针完全没进这个分支）。

### 2.3 12 个只有成功路径的号（显式允许清单）

`39:getpid 41:socket 60:exit 95:umask 102:getuid 104:getgid 107:geteuid 108:getegid 110:getppid 111:getpgrp 186:gettid 231:exit_group`

这不是缺口，是**语义上就没有错误路径**：这些号在内核里要么 `return 0`（`getuid`/`getppid` 一类，恒成功），要么只记一笔（`exit`/`exit_group`），要么只接受常量参数（`umask` 接受任意值、`socket` 的 domain/type 校验在页面层）。所以它们应当写进 gate 的**允许清单**而不是"待补"。真正的判据是：**允许清单以外的号出现 success-only 就红**。

怎么证明 `socket(41)` 确实没有可证明的错误路径？换一个角度测：把 net relay 关掉（`--no-net`），它就是 `-ENOSYS`（§2.4）。也就是说 41 的错误面在**特性闸门**上，不在参数上——它该由「relay 关闭」的 gate 负责，不该塞进参数矩阵。

### 2.4 relay 关闭时的降级（`--no-net`）

```
success+errno=61  success-only=11  errno-only=5  zero-hit=1
zero-hit: 41:socket (-38)
errno-only: 42:connect 44:sendto 45:recvfrom 54:setsockopt 55:getsockopt (全 -9 EBADF)
```

结论：**socket 族的成功路径只在「有 relay」的 live gate 里可测**。确定性 CI 只能断言"没有 relay 时 41 回 `-ENOSYS`、其余 5 个回 `EBADF`"——这本身也是一条有价值的断言（页面默认就是没 relay），但它不覆盖 socket 成功路径。这两件事必须在 gate 清单里分开记，不能拿 `--no-net` 的绿灯冒充 socket 覆盖。

### 2.5 真实工作负载打到哪些号（页面链路实测）

50 条真实 shell 命令，跑在页面同一套栈上（`adapter.mjs` + `vfs.mjs` + `tty-host.mjs` + `c6os.wasm` + 提升后的 BusyBox guest），每条命令一个全新 `ImageFs`（`/tmp` 写入不串味），合并每条命令的 `stats().syscalls`：

```
commands=50  wall=1980ms  distinct numbers=27
handled-covered=26/78   reached-but-not-in-ABI=1 (49:bind)
```

命中的 27 个号（次数）：`1:write(411) 5:fstat(316) 262:newfstatat(227) 14:rt_sigprocmask(159) 217:getdents64(139) 3:close(129) 13:rt_sigaction(113) 2:open(108) 0:read(83) 228:clock_gettime(68) 231:exit_group(68) 293:pipe2(5) 4:stat(14) 79:getcwd(14) 8:lseek(13) 33:dup2(13) 63:uname(15) 7:poll(1) 21:access(2) 32:dup(1) 35:nanosleep(2) 41:socket(3) 49:bind(1) 72:fcntl(1) 80:chdir(2) 83:mkdir(1) 87:unlink(2)`

**52 个处理号一次都没被碰到**：`16 17 22 28 39 42 44 45 54 55 60 62 81 82 88 90 91 95 96 102 104 107 108 110 111 115 118 120 137 138 157 160 186 200 204 218 230 234 257 263 264 266 267 268 273 292 302 316 318 332 334 439`。

按原因分类（这是 P1 语料设计的输入）：

| 原因 | 号 | 缺什么 |
|---|---|---|
| guest 里没有对应 applet | 82 `rename`(mv)、88 `symlink`(ln)、90 `chmod`、91 `fchmod`、263/264 `*at`、266 `symlinkat`、267 `readlinkat`、268 `fchmodat`、316 `renameat2`、102–120 身份号（`id`） | 页面 BusyBox 的 applet 只有 48 个（§4.3），`mv`/`ln`/`chmod`/`cp`/`id`/`find -exec` 都没有 |
| 非交互语料打不到 | 16 `ioctl`（TIOCGWINSZ 只在真 TTY 尺寸查询时出现）、7 的 tty 分支、230 `clock_nanosleep` | 需要 pty/尺寸门（已有 `check-winsize-node.mjs` / `check-pty-node.mjs` 可复用） |
| 静态 BusyBox 的启动路径不碰 | 218 `set_tid_address`、273 `set_robust_list`、334 `rseq`、302 `prlimit64` | 这些是 **glibc/动态链接器** 的启动序列；静态 musl BusyBox 不走。要用**自己编的探针 guest**（`check-kernel-pointers.mjs` 那套）而不是 shell 语料 |
| 网络 | 41/42/44/45/54/55 | 只有 live relay gate 能覆盖（§2.4） |
| 镜像/文件系统 | 137/138 `statfs`、257 `openat`、22 `pipe`、292 `dup3` | `openat`/`pipe` 是 `open`/`pipe2` 的旁路：静态 BusyBox 只用后者。要 C 探针 guest 直接调 |

### 2.6 现有 gate 的实测成本

| gate | 一次运行 | 断言数 |
|---|---:|---:|
| `tools/wasm-linux-abi/check-linux-syscall.mjs` | 208 ms | 397 checks / 396 ok |
| `tools/wasm-linux-abi/check-pipe2-kernel.mjs` | 124 ms | 26 |
| `tools/wasm-linux-abi/check-kernel-pointers.mjs` | 335 ms | 168 |
| `tools/wasm-linux-abi/check-signals.mjs` | 143 ms | 191 |
| `tools/wasm-linux-abi/check-socket-echo.mjs`（live，含 clang 编 guest） | 5,343 ms | 端到端 1 条 |
| `tools/wasm-linux-abi/run-x64lang-guest.mjs` | 263 ms | 合成 guest 1 条 |
| `web/x64-alpine/tests/check-cpuinfo-node.mjs`（页面链路） | 769 ms | 3 |
| **本文原型** `coverage-matrix.mjs`（内核矩阵） | 433 ms | 620 探针 / 363 号 |
| **本文原型** `coverage-matrix.mjs --page` | 1,980 ms | 50 命令 / 27 号 |

注意 `check-pipe2-kernel` / `check-kernel-pointers` **默认跑不起来**：它们读 `build/wasm-load/c6os.wasm`，而这个目标在本机默认参数下构建失败（§3.1），失败信息是 `kernel wasm is missing`。这不是本文改动引起的，是环境问题，记一行。

### 2.7 三个不同的"零"

别把三种"零"混成一个指标：

- **零命中（zero-hit）**：探针一条都没进这个分支 → 0 个。这最严重，出现即 bug。
- **只有成功（success-only）**：进了分支，但没有可证明的错误路径 → 12 个，且都在允许清单里。
- **页面零命中**：真实语料从没打到 → 52 个。**这不是 ABI 缺陷，是语料缺口**，由 §4 处理。

## 3. 三种覆盖率要分开算

### 3.1 行/分支覆盖率：今天没有，别假装有

实测事实（都可复现）：

| 检查 | 结果 |
|---|---|
| `c6c --help`（80 行）里 `-iE 'cover|gcov|kcov|profil|instr|sanitiz|trace|gprof'` | **0 条命中** |
| 本机是否有 `tcc` | 没有（`command -v tcc` 空） |
| `abi/wasm-linux/*.c6` 里的 `test "…" {}` 块 | **0 个** → `c6c -test` 这条路在本目录是空的 |
| `Makefile` 里 `coverage|gcov|kcov|profil` | **0 条** |
| `abi/`+`linux/`+`tools/` 里 `kcov|gcov` | **0 条** |
| `c6c -g` | 只对 `-c` 出的原生 `.o` 生效，「行号表 + DWARF 段」，wasm 链路用不上 |
| 内核冷构建 | `make build/wasm-core/c6os.wasm` **默认失败**：`WASM_C6` 默认指向 `/home/winger/c6/tcc/c6`（0.6.7），不支持 `--target=wasm32-unknown-unknown`；必须 `WASM_C6=/home/winger/.c6os/bin/c6.bak`（c6 0.6.3 TinyCC）。带正确编译器后 **612 ms** 构建完（571,231 B，sha256 `5768c61a…`，与 CI 里 pin 的 `bb710535…`/571,286 B 不同，但矩阵判定逐条相同） |

### 3.2 最便宜的诚实替代：在 LLVM IR 上插哨兵（已实测）

内核构建链路本来就有 LLVM IR：`c6 --emit-llvm` 出 `build/wasm-core/**/*.ll`，再由 `clang --target=wasm32-unknown-unknown` 链接。本机有 `opt` / `llvm-cov` / `llvm-profdata`（LLVM 19.1.4）。所以不用碰 c6c 也能做**基本块级**覆盖，代价是三步 40 行：

```sh
# 1) 在 IR 上插哨兵（不改源码、不改 Makefile）
for f in build/wasm-core/**/*.ll; do
  opt -passes=sancov-module -sanitizer-coverage-level=1 \
      -sanitizer-coverage-trace-pc-guard -S "$f" -o "$f.cov.ll"
done
# 2) 链接时加一个 40 行运行时（把命中记进位图，导出 lx_cov_count/lx_cov_bitmap）
clang --target=wasm32-unknown-unknown -nostdlib <原 WASM_CLANGFLAGS> \
      -Wl,--export=lx_cov_count -Wl,--export=lx_cov_bitmap \
      -o build/wasm-cov/c6os.wasm lx_cov_rt.c build/wasm-core/kernel/tick.ll.cov.ll …
# 3) 探针语料跑一遍，读位图
WASM_LINUX_ABI_C6OS=build/wasm-cov/c6os.wasm node tools/wasm-linux-abi/coverage-matrix.mjs --cov
```

第 2 步用的 `lx_cov_rt.c`（本文实测用的就是这份，直接抄）：

```c
/* wasm 侧 sancov(trace-pc-guard) 运行时：位图 + 惰性登记。
 * 不依赖 llvm.global_ctors 是否被执行：guard 第一次命中时现场发号。 */
#define LX_COV_MAX 512
static unsigned int lx_cov_hits[LX_COV_MAX / 32];
static unsigned int lx_cov_next = 0;

void __sanitizer_cov_trace_pc_guard(unsigned int *g) {
	unsigned int id;
	if (*g == 0u) {
		if (lx_cov_next >= LX_COV_MAX) return;
		lx_cov_next += 1u;
		*g = lx_cov_next;
	}
	id = *g;
	if (id <= LX_COV_MAX) lx_cov_hits[id >> 5] |= (1u << (id & 31u));
}

void __sanitizer_cov_trace_pc_guard_init(unsigned int *s, unsigned int *e) {
	(void)s; (void)e;
}

unsigned int lx_cov_count(void) { return lx_cov_next; }
unsigned int *lx_cov_bitmap(void) { return lx_cov_hits; }
```

实测结果（本机，pinned 内核的 `.ll`）：

- 6 个编译单元共 **227 个哨兵**，其中两个 ABI 单元 **167 个**（`wasm_linux_abi.ll` 112 + `wasm_syscall.ll` 55），其余 60 个在 `tick`/`port_wasm`/`c6os_wasm`/`wasm_core_main`。
- 插桩成本：`opt` 6 个单元 **247 ms**，链接 **587 ms**，产物 578,175 B（原件 571,286 B，**+6,889 B**）。
- **行为不变**：同一个 `--strict` 矩阵在插桩内核上给出与原件**完全相同**的 `66/12/0/0`（`success+errno=66 success-only=12 errno-only=0 zero-hit=0 enosys-proven=285`）。
- **覆盖数字**：把 6 种探针模式 × 363 个号（2,178 次调用）在**同一个**插桩实例里跑一遍，命中 **130/227** 基本块（其中 ABI 两个单元共 167 个哨兵）。也就是说今天的探针语料只问到 ABI 一半多的基本块，剩下的是错误分支和未覆盖的号。

局限（必须写在 gate 的输出里，不能含糊）：

1. **没有行号**。c6 的 `.ll` 不带 `!dbg`，`llvm-cov show` 逐行标注这条路走不通；`sancov` 只给"哪些块进过"，不给"哪一行"。
2. 哨兵号是**按首次命中顺序发的**（`llvm.global_ctors` 在 `--no-entry` 的模块里不保证执行），所以跨实例不可比，只能在一个实例里累加——原型就是这么做的（整段探针在同一个实例里再跑一遍，专用 `--cov`）。
3. 它是**分支面**的度量，不是"参数组合"的度量。参数组合仍由 §2 的探针矩阵负责。

如果要**逐行**归因，最便宜的诚实办法是源码注入：在 `abi/wasm-linux/*.c6` 的每个分支点插一行 `LX_COV(point)`（`#ifdef LX_COV`，零成本关闭），点表由注入脚本自己生成 → `(文件, 行, 原因)` 三元组天然存在。成本估计：ABI 两个文件的判定点约 **90–110 个**（78 个号 + 12 个拒绝号，每号 1–3 个分支），注入脚本 **~150 行**，构建加 **~700 ms**（多一遍 c6 编译）。这条路要改产品代码（`abi/**` + `Makefile`），本文不做，列在 P2。

### 3.3 号级覆盖率（已实现，`--json`）

就是 §2 的矩阵：`363` 号 × `{handled,rejected,unknown}` × `{success+errno, success-only, errno-only, zero-hit}`。这是最便宜、最稳定、最该进 CI 的一层，**已经可以直接跑**。

### 3.4 行为/差分覆盖率

`tools/parity/all-applets.mjs` 已经有差分框架（native `docker run --rm --network none <image> busybox <argv…>` vs wasm guest，比较合并输出 + 退出码，`EXPECTED_APPLETS = 405`）。它缺的不是框架而是**被测面**：页面 guest 只有 48 个 applet，405 个语料里绝大多数会以 `127 (not found)` 结束——这样的"一致"没有信息量（实测：`awk`/`uniq`/`readlink`/`id`/`cp`/`mv`/`ln`/`seq` 在本机页面 guest 上全是 `rc=127`）。差分语料必须**按 guest 实际 applet 面裁剪**，或者先把 applet 面扩上去（§4.4）。

## 4. 把 `alpine:3.22` 当工作负载引擎

### 4.1 镜像实测（`docker run --rm --network none alpine:3.22`）

| 事实 | 值 |
|---|---|
| 文件 / 符号链接 / 目录 | 89 / 335 / 98 |
| ELF 文件 | 17 |
| `/bin/busybox` | **808,712 B**，ET_DYN（PIE），`e_machine=62`，`e_entry=0x6ed1`，`.text` 627,097 B，24 个 section，**无 `.symtab`**，`.dynsym` 397 条，`.interp` 25 B，`.rela.dyn` 9,240 B |
| BusyBox 版本 | v1.37.0 (2025-11-21)，**304 个 applet** |
| `/etc` | 44 个文件；`/etc` + `/usr` 下只有 1 个 `*.sh` |
| `/lib/apk/db/installed` | 15,306 B，**16 个 `P:` 包** |
| 动态链接器 | `/lib/ld-musl-x86_64.so.1` 存在 |

### 4.2 为什么不能直接把 `/bin/busybox` 提上来

按 `docs/x64lang-dynamic-linking.md`（2026-12-07 实测版）：DT_RELR 已支持（patch `dt-relr.patch`），stripped 入口也已过去（`e_entry=0x6ed1` 不再报 `entry point is not the start of a sized function`）；**现在的第一阻塞在 DSO 内部**——musl `libc.so` 里未建模的 `f2 48 0f 2d`（`cvtsd2si`，`llrint`，libc+`0x549a1`），其后是 `libc.so` 的 `.dynsym` 无法给自己的函数定边界（`memcpy`/`memset` 是 `st_size=0`）。loader（`AT_BASE=0`）根本还没走到。

本文实测把这个缺口和镜像钉在一起了：`alpine:3.22` 的 `/bin/busybox` `e_entry` **正好是 `0x6ed1`**，且**确实没有 `.symtab`**（24 个 section 里只有 `.dynsym`）。也就是说：

> 页面今天用的 guest 不是镜像里的 `/bin/busybox`，而是另外编的**静态** BusyBox 1.38.0 提升件（`web/x64-alpine/build/busybox-sh-uya.wasm`，sha256 `e2edd99d…`，48 个 applet）。镜像里的动态 PIE 提升是**另一个项目的活**（`docs/x64lang-dynamic-linking.md` 的 stripped-entry 关），本文不把它当依赖。

所以 `alpine:3.22` 的正确用法是**语料与事实来源**，不是被测 guest 本体：镜像提供 applet 清单、`/etc` 数据形态、`apk` 工作流、真实文件布局；被测 guest 仍是静态提升件。

### 4.3 页面 guest 的 applet 面（实测 48）

```
ash busybox cat clear cut date df dmesg du echo env false find free grep gzip
head ifconfig kill less ls mkdir mount nc nslookup ping printf ps pwd rm sed
sh sleep sort stat tail tar top touch tr true uname uptime vi wc wget which xargs
```

对照镜像 304 个：**少 256 个**。缺的里面正好是 §2.5 的一批零命中号需要的：`awk cp mv ln chmod chown cpio diff dirname basename expr id readlink seq uniq xxd od chgrp tar(有的) tee split dd truncate install mknod mkfifo link unlink sync` 等等。**这就是"页面语料只打到 26/78"的根因，不是 ABI 实现的问题。**

### 4.4 三条通道（按代价从低到高）

**通道 A：`/etc` + `apk` 数据驱动的脚本语料（零成本，立刻可做）**
镜像实测有 44 个 `/etc` 文件、16 个包的 `installed` 数据库。用它做**输入数据**：把 `/etc/passwd`、`/etc/group`、`/etc/services`、`/etc/protocols`、`/lib/apk/db/installed` 放进测试镜像，用 guest 现有的 48 个 applet 去解析它们（`grep -c`、`cut -d: -f1`、`sort`、`sed -n 1p`、`wc -l`、`find`、`stat`、`umount`/`mount` 只读）。目标号：0/1/2/3/4/5/8/21/79/217/262（**今天已经覆盖**），价值是把它们从"碰巧碰到"变成"有断言"。

**通道 B：静态 BusyBox 加 applet（中等成本，收益最大）**
把 guest 构建的 applet 集合从 48 加到 `mv ln chmod chown id cp mkfifo ln unlink readlink dd seq uniq awk expr basename dirname` 等（**估计**每个 applet 让提升件大 3–8 KB，48→120 大约 +300–500 KB）。收益：一次把 82/88/90/91/263/264/266/267/268/316/102–120 这批号从"页面零命中"变成可达。

**通道 C：自己编的 C 探针 guest（已有的路）**
`check-kernel-pointers.mjs` / `check-socket-echo.mjs` 已经在做这件事（`clang --target=wasm32 -nostdlib`，只导入 `linux.syscall`）。凡是"静态 BusyBox 不走的路"——`openat`、`pipe`、`dup3`、`set_tid_address`、`set_robust_list`、`rseq`、`prlimit64`、`statfs`、`statx`、`faccessat2`——都应该走这条路，不要指望 shell 语料。这是**确定性 CI 能做的最硬的一块**，也是 P1 的首选。

### 4.5 语料 → 目标号 → 归属 gate

| 语料 | 打到的号 | 归属 |
|---|---|---|
| `alpine` `/etc` 数据解析（40 条命令） | 0,1,2,3,4,5,8,21,79,217,262 | `check-page-syscalls.mjs`（确定性） |
| 页面 50 条命令（本文原型现成） | 见 §2.5 | `check-page-syscalls.mjs`（确定性，baseline 快照） |
| C 探针 guest：at 族 | 257,263,264,266,267,268,316,439 | `check-kernel-pointers.mjs` 扩展（确定性） |
| C 探针 guest：启动序列 | 218,273,302,334,160,157 | 同上（确定性） |
| C 探针 guest：fs 元数据 | 137,138,332,83,87,82,88,90,91,80,81 | 同上（确定性） |
| C 探针 guest：pipe/dup 旁路 | 22,292,32,33,7(poll) | `check-pipe2-kernel.mjs` 扩展（确定性） |
| 信号/等待 | 13,14,35,230,62,200,234,60,231 | `check-signals.mjs` 扩展（确定性） |
| tty/尺寸 | 16(ioctl),7 | `check-winsize-node.mjs` / `check-pty-node.mjs`（live，已有） |
| TCP 客户端 | 41,42,44,45,54,55 | `check-socket-echo.mjs`（live，已有） |
| applet 差分 | 全部经由上面几类 | `tools/parity/all-applets.mjs`（裁剪语料后） |

### 4.6 每条语料的验收命令

```sh
# 镜像事实（不进 CI，人工复核）
docker run --rm --network none alpine:3.22 busybox --list | wc -l        # → 304
# 页面 applet 面
node tools/wasm-linux-abi/coverage-matrix.mjs --page --dist web/x64-alpine | tail -6
# 内核号矩阵（本文主 gate）
node tools/wasm-linux-abi/coverage-matrix.mjs --strict                  # 期望：允许清单外 0 gap
```

## 5. 错误路径与对抗性注入

### 5.1 五类探针（已实现）

`null` / `wild` / `high` / `badfd` / `huge`——见 §2.1 表。每类都绑定到具体的 errno 期望，不是"只要不是 0 就算过"：`null|wild|high` 必须 `-EFAULT(-14)`，`badfd` 必须 `-EBADF(-9)`，`huge` 必须给出任意非 `-ENOSYS` 的 errno。

### 5.2 归属 gate（谁负责哪类错误）

| 错误类 | 归属 | 现状 |
|---|---|---|
| 指针越界（`<0x180000`、`≥0x200000`、NULL） | `check-linux-syscall.mjs` + 本文矩阵 | 已覆盖 66 个号 |
| 坏 fd（空槽、越界、关闭后重用） | 同上 | 已覆盖 |
| 号不存在 | 同上（285 个号 `-38`） | 已覆盖 |
| 配额耗尽（`WASM_FD_MAX=256`、`WASM_OBJ_MAX=128`） | **缺**（P1） | 没测过 |
| 信号打断阻塞等待（EINTR） | `check-signals.mjs` 部分 | `nanosleep`/`clock_nanosleep` 的 EINTR **没测** |
| 特性闸门关闭（net relay 关） | `check-socket-echo.mjs` + `--no-net` | 已测（§2.4） |
| 内存上限（`WASM_MEM_LIMIT`、arena grow 失败） | `check-kernel-pointers.mjs` 部分 | grow 失败路径 **没测** |

### 5.3 还缺的具体错误路径（逐号，P1 清单）

| 号 | 缺的断言 | 怎么打 |
|---:|---|---|
| 0/1/17 `read`/`write`/`pread64` | 负长度、0 长度、`count > 窗口` | C 探针 guest（`count = 0x7fffffff`） |
| 2/257 `open`/`openat` | 不存在的路径、超长路径（`>4096`）、`O_DIRECTORY` 于普通文件 | shell + C 探针 |
| 22/293 `pipe`/`pipe2` | fd 表满时 `EMFILE` | 循环 open 到 256 再 pipe |
| 41–55 socket 族 | 未连接时 `sendto` → `ENOTCONN`；`connect` 到关闭端口 → `ECONNREFUSED`；fd 类型不符 → `ENOTSOCK` | live relay |
| 79 `getcwd` | `size=0` → `-EINVAL`、`size>4096` → `-EINVAL`、缓冲太小 → `-ERANGE(34)` | 已有断言，补 `size=1` 边界 |
| 217 `getdents64` | 缓冲 0 → `-EINVAL`；缓冲正好装一半 → `EINVAL` 而不是截断 | C 探针 |
| 230/35 睡眠 | 被信号打断 → `-EINTR`，剩余时间写回 `rem` | itimer + `check-signals` |
| 273 `set_robust_list` | `len != 24`（`WASM_ROBUST_LIST_SIZE`）→ `-EINVAL` | C 探针 |
| 334 `rseq` | `len != 32`（`WASM_RSEQ_SIZE`）/ 签名错（`WASM_RSEQ_SIG 0x53053053`）→ `-EINVAL` | C 探针 |
| 160/302 `setrlimit`/`prlimit64` | 未知资源 → `-EINVAL`；`pid` 不是自己 → `-ESRCH` | C 探针 |
| 332 `statx` | `mask` 含不支持的位 → `-EINVAL`；`buf` 对齐 | C 探针 |
| 318 `getrandom` | 长度 0（合法，返回 0）；`flags` 非法 → `-EINVAL` | C 探针 |

### 5.4 对抗性/异常注入

1. **特性闸门注入**（已有先例）：关掉 net relay，断言 41→`-ENOSYS`、42/44/45/54/55→`-EBADF`（实测就是这个结果）。同样的手法可以给 fs/tty 用。
2. **配额耗尽**：连续 `open` 到 fd 表满（`WASM_FD_MAX=256`），断言第 257 次是 `-EMFILE`；连续 `socket` 到对象表满（`WASM_OBJ_MAX=128`）断言 `-ENFILE`。这两条今天没有任何 gate。
3. **内存边界**：把 arena 打到 `grow` 失败（`WASM_ARENA_MIN_PAGES=8`，每次至少 512 KiB），断言返回错误而不是 trap。
4. **阻塞不返回**（实测发现的行为）：裸 `tr a-z A-Z` 在页面 guest 上会一直等 stdin，宿主不喂字节就永不返回（原型跑的时候卡了 25 s 被 `timeout` 杀掉，改成 `echo abc | tr a-z A-Z` 才过）。这类"没有 EOF 的 read(0)"必须在 gate 里配超时兜底，否则 CI 会挂死而不是红。**这是必测项，不是可选项。**

### 5.5 防回退：12 个必须 `-ENOSYS` 的号

`12 43 46 47 48 49 50 51 52 53 288 299` —— 断言语义：**任何情况下**都返回 `-38`，且不许出现"近似成功"（legacy 分发对 `send=44/recv=45/sendto=46/recvfrom=47` 有另一套号表，一旦有人把规范入口接到 legacy 上就会"看起来成功"，这正是这套断言要挡的回归）。这条应该放在 P0，因为它挡的是**语义错乱**而不是覆盖率。

## 6. 成本与 CI 预算

### 6.1 实测成本（本机，62 GB / 44 核 / node v24.13.1）

| 步骤 | 墙钟 | 说明 |
|---|---:|---|
| 内核冷构建 | 612 ms | `WASM_C6=c6.bak`；默认参数会失败 |
| 插桩（`opt` × 6 单元） | 247 ms | sancov |
| 插桩内核链接 | 587 ms | +6,889 B |
| 内核号矩阵（620 探针 / 363 号） | 433 ms | 含每个探针一次实例化 |
| 页面语料（50 命令） | 1,980 ms | ≈ 40 ms/命令（实例化占大头） |
| `check-linux-syscall.mjs` | 208 ms | 现有 |
| `check-signals.mjs` | 143 ms | 现有 |
| `check-socket-echo.mjs` | 5,343 ms | live，含 clang 编 guest |

### 6.2 挂哪一层

`tools/ci/run-node-suites.mjs` 是确定性套件注册表（实测 **33 个 required id** + **2 个 known-red**：`chromium-shell-agent`、`chromium-full-page`）。新 gate 的定位：

- **`check-node-suites`（确定性，每 PR）**：内核号矩阵（433 ms）、页面语料 baseline（1.98 s）、C 探针 guest 扩展（< 1 s/个）。
- **live / 可选（不进 check-node-suites）**：socket 族成功路径（需要 relay）、TCP echo、wget/TLS、ping（原始套接字）。
- **人工/发布前**：插桩内核的 `--cov` 报告（§3.2），因为它依赖 `opt` 和一套额外产物，不该绑在 PR 上。

### 6.3 预算估计

| 新增项 | 估计成本 | 依据 |
|---|---:|---|
| 号矩阵 gate（含 `--strict` 允许清单） | **0.5 s** | 实测 433 ms |
| 页面语料 gate（50 命令） | **2 s** | 实测 1,980 ms |
| 页面语料扩到 200 命令 | **8 s**（估计） | 40 ms/命令 |
| C 探针 guest × 6 组 | **3–5 s**（估计） | `check-kernel-pointers` 335 ms/168 断言，规模 ×10 |
| 插桩构建 + `--cov` 报告 | **1.5 s + 探针时间**（实测 834 ms 构建） | §3.2 |
| 总（P0+P1 确定性部分） | **≈ 15 s** | 现有套件里 `check-socket-echo` 一项就是 5.3 s，这个量级可接受 |

## 7. P0/P1/P2 backlog

| # | 优先级 | 名字 | 关掉的号/问题 | 验收命令 | 「done」的度量 |
|---|---|---|---|---|---|
| P0-1 | P0 | `tools/wasm-linux-abi/check-linux-syscall-errors.mjs`：本文矩阵转正（620 探针 + 12 个允许清单） | 把 66/78 的成功+错误双证固化成断言；挡住"实现了一半"的号 | `node tools/wasm-linux-abi/check-linux-syscall-errors.mjs` | 退出 0 且输出 `success+errno=66 success-only=12 errno-only=0 zero-hit=0 allowlist=12`；允许清单**之外**任何 success-only 即失败 |
| P0-2 | P0 | `tools/wasm-linux-abi/check-page-syscalls.mjs`：50 条页面命令 baseline（本文 `--page` 转正） | 把 27 个号锁成基线；52 个零命中号记录为显式待补 | `node tools/wasm-linux-abi/check-page-syscalls.mjs` | 退出 0；`handled-covered >= 26/78` 且命令集/输出与快照一致；**新增**零命中号回归即失败 |
| P0-3 | P0 | 12 个必 `-ENOSYS` 号的防回退断言（可并入 P0-1） | 12/43/46/47/48/49/50/51/52/53/288/299 | 同 P0-1 | 12/12 = `-38`，且 legacy 号表映射改动即失败 |
| P0-4 | P0 | 把 `--dump-stats`（或等价导出）加到页面 adapter，让**每个**页面 gate 都能自动吐 `stats().syscalls` | 今天只能靠本文自建语料；现有 gate 取不到号级数据 | 任一页面 gate 加 `--dump-stats` | 每个页面 gate 跑完都能输出 `{numbers:[...]}`，CI 汇总成"套件 × 号"表 |
| P1-1 | P1 | C 探针 guest 扩展（`check-kernel-pointers.mjs` + 新 3 组） | 218/273/302/334/160/157/137/138/332/257/263/264/266/267/268/316/439/22/292/32 | `node tools/wasm-linux-abi/check-kernel-pointers.mjs` | 处理号覆盖面从 26/78 提到 **≥ 50/78** |
| P1-2 | P1 | 配额耗尽 + 内存边界 gate | `WASM_FD_MAX=256`/`WASM_OBJ_MAX=128`/arena grow | `node tools/wasm-linux-abi/check-limits.mjs` | fd 第 257 次 `-EMFILE`、obj 第 129 次 `-ENFILE`、grow 失败不 trap |
| P1-3 | P1 | EINTR gate（itimer + `nanosleep`/`clock_nanosleep`） | 35/230 | `node tools/wasm-linux-abi/check-signals.mjs`（扩展） | 有信号时 `-EINTR` 且 `rem` 被写回 |
| P1-4 | P1 | guest applet 面 48 → ≥ 120（通道 B） | 解锁 82/88/90/91/267 等一批 | 页面语料重跑 | 页面零命中号从 52 降到 **≤ 25** |
| P2-1 | P2 | 源码注入 `LX_COV` 逐行归因（ABI 两文件 ~100 点） | 行级覆盖率（今天完全没有） | `make build/wasm-cov/c6os.wasm && …` | 每个号的分支点在报告里有 `(文件, 行)` |
| P2-2 | P2 | `sancov` 报告接入（§3.2，已在原型里跑通） | 基本块级趋势线 | `coverage-matrix.mjs --cov` | 每 PR 记录 `hit/227`，掉 10% 即告警 |
| P2-3 | P2 | `all-applets.mjs` 语料按 guest applet 面裁剪 + 扩 `alpine` 数据语料 | 差分覆盖 | `node tools/parity/all-applets.mjs --filter …` | 差值语料 **0 个 `127 (not found)`** |

## 8. 复现（本机命令，全部加内存上限）

```sh
R=/media/winger/_dde_data/c6wk/c6os
W=$R/.git/dsh-worktrees/session-b04bdadc-3e16-44e4-8c28-cb703445
cd $W

# 内核构建（默认 WASM_C6 不支持 wasm32，必须显式指定）
make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak     # 612 ms

# 号矩阵（§1、§2.2）
node tools/wasm-linux-abi/coverage-matrix.mjs                            # 433 ms
node tools/wasm-linux-abi/coverage-matrix.mjs --json | jq .counts
node tools/wasm-linux-abi/coverage-matrix.mjs --no-net                   # §2.4
node tools/wasm-linux-abi/coverage-matrix.mjs --strict                   # 期望：12 gap（允许清单）

# 页面语料（§2.5，需要先 stage 页面树）
node tools/wasm-linux-abi/coverage-matrix.mjs --page --dist web/x64-alpine   # 1,980 ms

# 插桩内核（§3.2）
#   见 3.2 的三步；跑完读 lx_cov_count()

# 现有 gate 基线
node tools/wasm-linux-abi/check-linux-syscall.mjs                        # 208 ms，PASS
node tools/wasm-linux-abi/check-signals.mjs                              # 143 ms，PASS
```

跑 guest 的命令一律套内存上限（本文所有 guest 运行都是这么跑的）：

```sh
timeout 900 systemd-run --user --scope --collect \
  -p MemoryMax=6G -p MemoryHigh=4G -p MemorySwapMax=0 -- node <script>
```
