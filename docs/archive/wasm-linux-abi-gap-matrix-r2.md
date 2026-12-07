> **已归档（2026-12-07）**：本文件描述的是2026-12 的一次性只读 ABI 差距矩阵 R2，现行文档是 [docs/wasm-linux-abi-coverage.md](../wasm-linux-abi-coverage.md)。

# wasm32-linux ABI 差距矩阵 R2（2026-12，只读审计）

> 依据实际代码，不改代码/Makefile/既有文档。行号：`H:`=`tools/wasm-linux/linux-host.mjs`，
> `V:`=`tools/wasm-linux/vfs.mjs`，`C:`=`tools/wasm-abi/coverage.mjs`，其余为 `docs/` 文档。

## 0. 口径（先读，否则会读错统计）

- **两个不同表面**：guest 真正看到的是 Node 宿主导入 `linux.syscall` /
  `linux.get_thread_area` / `linux.fork`（H:2060-2066）。`coverage.mjs` 只扫描
  c6os 内核分支 `abi/wasm-linux/wasm_syscall.c6`（C:36-38、298-313）；它的
  `implemented=27 stub=2 missing=304 total=333`（abi-coverage.md:22、388）
  **不是宿主表**，不可当成本矩阵的支持数。
- 号表是 musl wasm32 的 **asm-generic**（read=63、exit=93、socket=198、
  socketpair=199、wait4=260），不是 x86-64；c6os 宏本身还有漂移（abi-coverage.md:35-38）。
- 状态：`real`=有真实字节/状态/调度；`stub(假成功)`=返回 0 或固定值但没做事；
  `honest-ENOSYS`=有意 -38 保留 musl 回退链；`missing`=落 default -ENOSYS
  （H:1987-1989）；`n/a`=wasm 平台边界，不是待补 syscall。

## 1. 分类矩阵

### 1.1 进程 / fork / exec / wait

| syscall (asm nr) | 状态 | 证据 | 后果（Alpine / 工具链） |
|---|---|---|---|
| `linux.fork`（import，非 syscall） | real | H:2036-2058、585-606；check-fork.mjs:93 | git/make 的子进程真实可跑；需 Asyncify 重链 |
| `execve`(221) | real | H:1925-1926、1549-1557、479-523 | 从 guest VFS 加载 **wasm 镜像**（非 ELF）；保留 pid/cwd/fd（除 CLOEXEC）、PATH 查找 |
| `wait4`(260) | real | H:1927-1928、407-449、572-583 | 真回收状态码；阻塞时 Asyncify 挂起而非空转；无 waitid |
| `exit`(93) / `exit_group`(94) | real | H:1912-1914、611-615 | 退出码可传播；子进程 trap 记为 rc=0（H:550-555，失败路径会失真） |
| `getpid`(172)/`gettid`(178)/`getppid`(173) | real | H:1936-1940 | 每进程 PID 不同，满足 git/make 基本需要 |
| `wasm_get_args`(245)、`set_thread_area`(244) | real | H:1972-1973/1492-1545、1970-1971/1812-1815 | musl `_start` 与 TLS 基址可用；仅标量 TLS |
| `clone`(220)、`clone3`(435) | honest-ENOSYS | H:1922-1924、1987-1989 | 同步 syscall 不能当 Asyncify 挂起点；pthread/`__clone` 不可用 |
| `set_tid_address`(96) | stub(假成功) | H:1915-1916 | 固定返回 1，不记录 clear_child_tid |
| `set_robust_list`(99)/`get_robust_list`(100) | stub(假成功) | H:1917-1919 | 与 futex 一起缺失时 robust mutex 无意义 |
| `sched_yield`(124) | stub(假成功) | H:1920-1921 | 不调度；单线程 guest 无实际影响但不得算支持 |
| `waitid`(95) | missing | H:1987-1989 | 仅用 wait4 的程序不受影响 |

### 1.2 fd / pipe / socket（fd 层）

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `read`(63)/`write`(64) | real | H:1889-1892、1010-1028；V:666-734 | stdio/文件真实跨内存读写 |
| `readv`(65)/`writev`(66) | real | H:1893-1896、1029-1085 | stdio 向量 I/O 可用 |
| `close`(57)、`dup`(23)、`dup3`(24)、`fcntl`(25) | real | H:1874-1875/1086-1092、1846-1851；H:1343-1374；V:279-348 | 重定向/继承可用；fcntl 只支持 DUPFD/GETFD/SETFD/GETFL/SETFL/DUPFD_CLOEXEC |
| `pipe2`(59) | real | H:1876-1882、762-768、810-855 | 真内存字节队列，EOF/EPIPE 由活跃 fd 数推导（H:272-286） |
| `socketpair`(199)，仅 AF_UNIX | real | H:1883-1884、788-808；check-socket.mjs:3-15、131 | 双向真实传输，可作 subprocess 通道；非 AF_UNIX 返 EAFNOSUPPORT（H:790） |
| `ppoll`(73)/`ppoll_time64`(414) | real（有界） | H:1897-1898、1982-1983、1396-1453、1254-1290 | 按真实 fd 状态报事件，不再假成功；stdin 就绪未知、超时一次最多 5 s（H:1378-1382） |
| `statx`(291) | honest-ENOSYS | H:1978-1979；abi-gaps.md:28-29 | 触发 musl 回落 fstat/newfstatat，必须保持 |
| `pselect6`(72)、`epoll_create1`(20)/`epoll_ctl`(21)/`epoll_pwait`(22)、`eventfd2`(19)、`timerfd_*`(85-87) | missing | H:1987-1989；musl 号表 vendor/musl/.../syscall.h.in:41-45、201、312-315 | 依赖这些事件泵的程序直接失败（musl wasm32 无 `select`） |
| `poll`(private)、`send`/`recv`（c6os 存量） | n/a | abi-coverage.md:40-48 | musl wasm32 走 `ppoll`/`sendto`/`recvfrom`，这些分支对 guest 是死路 |

### 1.3 mmap / brk

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `brk`(214) | real | H:1960-1961、1565-1589 | 真 `memory.grow`；但 musl wasm32 不用它（abi-gaps.md:14-17） |
| `mmap`(222) | real（受限） | H:1964-1965、1725-1779 | 仅 `PROT_READ\|WRITE` + `MAP_PRIVATE\|ANONYMOUS` + offset=0；拒绝 MAP_FIXED，返回真线性地址并清零 |
| `munmap`(215) | real | H:1962-1963、1781-1788 | 真回收区间，可复用空洞 |
| `mprotect`(226) | stub(假成功) | H:1966-1967、1790-1808 | 只改账本；wasm 无页保护位，不能阻止越权写 |
| `mremap`(25)、`madvise`(233)、文件映射 / MAP_SHARED、`shm*`(194-197) | missing | H:1732、1987-1989；alpine-v4-design.md:182-183 | git/c6 需 mmap 回退；无共享内存、无零拷贝 |

### 1.4 信号

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `rt_sigaction`(134)/`rt_sigprocmask`(135) | real（有界） | `check-signal.mjs`；`linux.sigaction` 专用 import | 真正保存 disposition/mask 并投递；仅 syscall 边界递送，ucontext 寄存器为零 |
| `kill`(129)/`tkill`(130)/`tgkill`(131) | real（有界） | `check-signal.mjs`；构造真实 128B siginfo + 168B ucontext 并通过 wasm 间接表调用 handler | 自目标可真实投递/阻塞后补投；非自目标返 `-ESRCH`，stop 信号返 `-EINVAL` |
| `sigaltstack`(132)、`rt_sigsuspend`(133)、`rt_sigpending`(136)、`rt_sigtimedwait`(137)、`rt_sigqueueinfo`(138) | missing | `linux-host.mjs` default -ENOSYS | musl 信号族其余分支仍不可用 |
| `signalfd4`(74)、`pidfd_send_signal`(424) | missing | `linux-host.mjs` default -ENOSYS | 事件循环无信号源；无进程组/会话语义 |

### 1.5 时间

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `clock_gettime`(113, 8B)/`clock_gettime64`(403, 16B) | real | H:1952-1953/1956-1957、1165-1181 | 16B time64 优先，满足 musl |
| `gettimeofday`(169) | real | H:1954-1955、1183-1190 | 16B timeval |
| `utimensat`(88)/`utimensat_time64`(412) | real | H:1908-1909/1980-1981、1478-1482 | 文件时间戳可写 |
| `nanosleep`(101)、`clock_nanosleep`(115)/`clock_nanosleep_time64`(407) | missing | H:1987-1989（case 35 是 unlinkat，不是 nanosleep）；musl 号表 :174、30 | `sleep`/定时等待失败；ppoll 内部 sleepMs 不是 syscall |
| `clock_getres`(114)、`getitimer`(102)/`setitimer`(103)、`timer_*`(107-111)、`clock_settime`(112) | missing | H:1987-1989 | 定时器/闹钟全部不可用 |

### 1.6 文件系统 / VFS

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `openat`(56)、`fstat`(80, 104B kstat)、`newfstatat`(79) | real | H:1872-1873/1903-1904/1901-1902；1104-1128、982-1009；V:528-551 | stat/fd 真实；guest `/` 是宿主目录，chroot+realpath 隔离（V:384、419、423、443） |
| `getdents64`(61)、`readlinkat`(78) | real | H:1885-1886/1899-1900、1142-1153/1993-2000；V:829-914 | `ls`/`readlink` 可用 |
| `getcwd`(17)、`chdir`(49)、`fchdir`(50) | real | H:1844-1845、1868-1871；1154-1163；V:942-964 | 每进程 cwd 独立（H:353-362） |
| `mkdirat`(34)、`unlinkat`(35)、`symlinkat`(36)、`renameat`(38) | real | H:1854-1861；V:855-914 | 包管理器基本操作可用 |
| `truncate`(45)/`ftruncate`(46)、`fsync`(82)/`fdatasync`(83) | real | H:1862-1865、1905-1907；V:966-1014 | 落盘可见（无持久块设备/配额，alpine-v4-design.md:186） |
| `faccessat`(48)/`faccessat2`(439)、`utimensat`（见 1.5） | real | H:1866-1867、1984-1985；V:915-940 | 权限检查按宿主文件系统 |
| `getrandom`(278) | real | H:1976-1977、1203-1210 | `crypto.randomBytes`，TLS/密钥可用 |
| `uname`(160) | stub(合成值) | H:1932-1933、1194-1201 | 固定 `6.0.0-wasm32`，不是宿主内核信息 |
| `prlimit64`(261) | stub(写侧假成功) | H:1974-1975、1212-1237 | 写侧"接受并忽略"；读侧是常量表，无真实记账 |
| `linkat`(37)、`mknodat`(33)、`fchmod`(52)/`fchmodat`(53)、`fchownat`(54)、`flock`(32)、`fallocate`(47)、`statfs`(43)/`fstatfs`(44)、xattr(5-16)、`sync`(81)/`syncfs`(267)、`getgroups`(158) | missing | H:1987-1989；abi-coverage.md:81-137 | `install`/`cp -a`/锁文件/`df` 等失败或降级 |

**`/proc` 完整性（页面侧，见 `web/x64-alpine/web/procfs.mjs`）**：本表其余行是
wasm32 页面对宿主内核 syscall 的映射；x64-alpine 页面的 `/proc` 则完全由页面
模块合成，不经过宿主。可用文件：`/proc/{uptime,meminfo,loadavg,version,stat,
mounts,cpuinfo}`、`/proc/net/{dev,if_inet6}`、`/proc/self`（+`thread-self`）、
活进程 `/proc/<pid>/{stat,status,cmdline,comm,maps,exe,cwd,root}`，`/proc` 目录
可 `getdents64` 列举。`/proc/cpuinfo` 是**固定虚拟 CPU 模型**而不是宿主探测：
值来自 x64lang 提升器的 `cpuid_value`（`docs/semantics.md` §2.10），单处理器，
`flags` 只有 `fpu de cmov fxsr sse sse2 syscall lm`（叶 1 `EDX=0x07008005`
= `FPU|DE|CMOV|FXSR|SSE|SSE2`，扩展 `EDX=0x20000800` = `SYSCALL|LM`），
不声明 `TSC`/`MMX`/`CLFSH`/`HTT`/`SSE3`/`AVX`/`AVX2`/`FMA`/`FSGSBASE`；
`cpu MHz`/`microcode`/`cache_alignment`/`address sizes` 不输出，`bogomips`
固定 `0.00`。所以 `cat`/`head`/`grep -q sse2` 这类探测可用，但输出在任何宿主
上字节相同。证据：`tests/test-procfs.mjs`（字节级 + CPUID 位双向映射）、
`tests/check-cpuinfo-node.mjs`（页面栈 guest）。

### 1.7 ioctl / TTY

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `ioctl`(29) `TCGETS`(0x5401) | real（有界） | `check-pty.mjs`；每 PTY 对独立 60B termios | 真 PTY slave 可读取/设置 termios；非 TTY fd 返回 `-ENOTTY` |
| `ioctl` `TIOCGWINSZ`(0x5413) | real（有界） | `check-pty.mjs`；每 PTY 对独立 8B winsize | 读写真实 winsize；非 TTY stdio 不再伪造宿主行列 |
| `ioctl` `FIONREAD`(0x541b) | real（有界） | H:1329-1337、1254-1278 | 只报可核算字节；未知 fd 报 0，不再恒 0 假成功 |
| `TCSETS`/`TIOCSWINSZ` | real（有界） | `check-pty.mjs`；真 PTY 对字节队列 + termios/winsize 状态 | `tcsetattr`/`stty`/raw 模式在 PTY fd 上有效；`TIOCSCTTY` 仍缺 |
| PTY 核心 | real（有界） | syscall 1001 真 master/slave fd；ECHO/ICANON、EOF/EPIPE、跨 fd 双向传输 | 无 `/dev/pts` 节点、`ptsname`、控制终端 |
| 控制终端、作业控制（fg/bg、进程组、session leader） | missing | `check-pty.mjs` 未覆盖；`linux-host.mjs` 无前台进程组 | 交互 shell 的作业控制不得称支持 |

### 1.8 网络

| syscall (asm nr) | 状态 | 证据 | 后果 |
|---|---|---|---|
| `socket`(198)、`bind`(200)、`listen`(201)、`accept`(202)、`connect`(203)、`getsockname`(204)/`getpeername`(205)、`sendto`(206)/`recvfrom`(207)、`setsockopt`(208)/`getsockopt`(209)、`shutdown`(210)、`sendmsg`(211)/`recvmsg`(212) | missing | H:1987-1989；H:121-126 显式声明；abi-coverage.md:140-154 已过时 | **AF_INET/UDP/TCP 全无**；curl/wget/git HTTPS 无法在 guest 内联网 |
| `socketpair`(199) AF_UNIX | real | 见 1.2；H:790 拒绝其它域 | 仅本机子进程通信，不能替代网络 socket |
| DNS `getaddrinfo` | missing（无 syscall 入口） | abi-gaps.md:33-39；generic-design.md:92-95 | 可放 `/etc/resolv.conf` 到 VFS，但无 socket 仍解析失败 |
| `hostExec`(1000) | n/a（opt-in 非 ABI） | H:1947-1949、894-981、201-204 | 仅 V1-V3 宿主 spawn 桥，默认关闭；不算 V4 |

### 1.9 动态加载 / 工具链（非 syscall 边界）

| 能力 | 状态 | 证据 | 后果 |
|---|---|---|---|
| `dlopen`/`dlsym` | n/a | abi-gaps.md:53-57；generic-design.md:173-176 | musl wasm32 无动态加载器，只能静态链接 |
| 64 位指针 ABI | n/a | guest-linker-feasibility.md:62-64、119-120 | wasm32 ILP32；c6c 的 64 位 syscall 参数被截断，x86 ELF 不在范围 |
| guest wasm 链接器 | real（受限原型） | `tools/wasm-c6-compat/check-ll-link.mjs` | guest 内解析真 IR、写合法 wasm；已覆盖 globals/i64，间接调用/ctor 仍待补；不是 clang/LLD |
| c6 `-c`/`-ar` | real（有界） | alpine-v4-design.md:159-162 | 真 ELF64 ET_REL/archive；`c6 file.c -o program` 仍失败 |

## 2. fake success 清单（一律不得计入 supported）

| 项 | 位置 | 实情 |
|---|---|---|
| ~~`rt_sigaction`(134)/`rt_sigprocmask`(135)~~ | 旧审计项，已移除 | 现为真实 disposition/mask 与 handler 投递（见 §1.4），不再是假成功 |
| `umask`(166) | H:1934-1935 | 固定 `0o022`，宿主 umask 未改 |
| `set_robust_list`(99)/`get_robust_list`(100) | H:1917-1919 | `return 0`，无 robust list |
| `sched_yield`(124) | H:1920-1921 | `return 0`，不调度 |
| `set_tid_address`(96) | H:1915-1916 | 固定 `return 1` |
| `getuid`/`geteuid`/`getgid`/`getegid`(174-177) | H:1941-1945 | 固定 0（非真实凭证查询） |
| `mprotect`(226) | H:1790-1808 | 只改账本，无真正保护 |
| `prlimit64`(261) 写侧、`uname`(160) | H:1227-1229、1194-1201 | 忽略写入 / 合成固定值 |

对照：ppoll 与 FIONREAD 已按真实 fd 状态实现（H:1396-1453、1254-1337），
不再属于假成功；但 stdin 就绪未知（1259-1266）仍会少报事件。

## 3. 结论

- **新近确认为 real**：Asyncify `linux.fork`（H:2036-2058 + 585-606，快照 364-391）、
  VFS `execve`（479-523）、`wait4`（407-449）、`pipe2`（762-855）、匿名 `mmap`（1725-1779）、
  **无 COW 的整内存进程快照**（364-391：`Buffer.from` 拷贝 + 恢复写回，父子各自独立内存，
  不共享写时复制页）。已由 check-fork.mjs / check-socket.mjs / check-make-recipe.mjs 覆盖。
- **新近确认为 real（有界）**：`rt_sigaction`/`rt_sigprocmask`/`kill`/`tkill`/
  `tgkill` 真实投递（`check-signal.mjs`，含阻塞后补投、fork 继承、SIG_DFL/SIG_IGN），
  AF_UNIX `socketpair`（`check-socket.mjs`），guest IR→wasm 写出器的 globals/i64
  （`check-ll-link.mjs`），bash 5.2.26 有界非交互执行（`build-bash.sh`）。
- **仍是缺口**：futex/线程、AF_INET socket 与 DNS、PTY/termios/作业控制、
  `dlopen`、64 位指针 ABI、完整 guest wasm 链接器；`clone`/`fork` 无 COW，
  `execve` 只能加载 wasm 镜像（alpine-v4-design.md:163-176）。
- 旧文档 `implemented=27 stub=2` 是 **c6os 内核分支**统计；宿主表已扩到约 59 个
  dispatch 号（H:1841-1990），其中假成功不少于 8 处（§2）。写最终报告时按本矩阵口径。
