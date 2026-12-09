# c6os-linux-abi 标准 v0

**状态：规范（normative）。** 本文只定义 c6os-linux-abi 本身。基准是
**x86_64 Linux 系统调用 ABI**，不是 wasm32 的 asm-generic 号表。

## 1. 定义

c6os-linux-abi 是 **x86_64 Linux ABI 的一个严格子集**：

- **同号**：使用 x86_64 Linux `syscall_64.tbl` 的编号（`read=0`、`write=1`、
  `openat=257`、`socket=41`、`mmap=9`、`gettid=186`…）。
- **同参数顺序**：第 1..6 个参数就是 x86_64 Linux 的第 1..6 个参数，不重排。
- **同返回**：`rax` 的 64-bit 结果；成功 `>=0`，失败 `-errno`；不用第二返回值。
- **同结构布局**：所有 ABI 可见结构按 x86_64 Linux UAPI 的字段、宽度、偏移、
  对齐固定，包括 8 字节指针/`long`/`size_t`。**不是** wasm32 C 默认的 ILP32
  布局。
- 本文未收录的调用不提供；返回 `-ENOSYS`。不得用别的调用冒充。

**跨架构含义**：同一份 Linux 源码面向同一套号/结构；在 wasm32 上通过
**64-bit ABI 字 + 64-bit 结构槽**承载 x64 字节布局，普通 wasm32 C 的 4 字节
`long`/指针不能直接充当 ABI 结构。需要 ABI 头文件/libc 做类型转换。

## 2. 兼容边界（Linux / POSIX / libc）

| 层 | 是否兼容 | 准确含义 |
|---|---|---|
| x86_64 Linux syscall ABI | **是，严格子集** | 号、参数顺序、返回、结构、errno 与 x64 一致 |
| Linux UAPI 头文件 | **源码兼容** | 用 x86_64 Linux UAPI 定义；不另造布局 |
| Linux/POSIX 源码 | **有条件兼容** | 只使用本文子集的源码重新编译到目标架构即可，不改代码 |
| POSIX API | **部分** | POSIX 是 libc 层 API；只有 libc 落到本文子集且语义覆盖的函数可用 |
| libc ABI | **不自动兼容** | c6os 不定义 libc ABI；glibc 的 ELF/动态链接/.so 不能加载 |
| Linux 原生 ELF 二进制 | **否** | 必须重新编译；不是 x86_64 ELF 二进制兼容 |
| wasm32 二进制 | **是** | 只导入 `linux.syscall` 的 wasm32 模块；用 x64 号/结构 |

### 2.1 单地址空间（MMU-less）端

门的完整形式是 `C6OS_CAP_MMU|USER|IRQ_USER`（`include/c6os/caps.h` 的
`C6OS_CAP_LINUX_ABI_FULL`）。没有 MMU 但有用户态/陷入/可被打断的端
（`C6OS_CAP_LINUX_ABI_FLAT = USER|IRQ_USER`，目前是 ESP32-S3/Xtensa）
可以支持本文的**同一套号、参数、返回、结构与语义**，但必须如实声明：

- **没有地址空间隔离**：用户态与内核同一地址空间，客机被默认为受信；
- 客机必须**重新编译到该架构**（§2 的“Linux 原生 ELF 二进制：否”），
  本文不承诺 x86_64 二进制可执行；
- 陷入/传参的**寄存器绑定**由端口定义（见 `docs/c6os-s3-linux-abi.md`）：
  本文规定的 7 个 64-bit 字的语义不变，只规定它们如何搬运。

## 3. 调用约定

### 3.1 入口

```text
linux.syscall(nr: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64, a6: i64) -> i64
```

- 七个 **64-bit** 字，和 x86_64 的 `rax,rdi,rsi,rdx,r10,r8,r9` 语义一一对应。
- `nr` 的低 32 位是 x86_64 系统调用号，高位必须为 0；高位非 0 返回 `-EINVAL`。
- 参数按 x64 顺序；64-bit 值不拆字，不需要 `_llseek` 那种 high/low 约定。
- guest 指针是 64-bit 值，必须零扩展到 wasm 线性内存偏移；高 32 位非 0 或
  越界返回 `-EFAULT`。
- 不使用 WASI；不使用 `env.uya_wasm_syscall` 或 Win32 控制台 ABI。

实现分层（语义接口 / 每个架构一份实现 / 薄适配器，以及 `.c6i` 为什么不可用）
见 `docs/linux-abi-layering.md`。入口本身仍是上面的 `linux.syscall`，号、结构、
返回值都不变。

`_start`、argv/envp 的装载方式属于 **loader 约定**，不是系统调用 ABI；
本文不把 `wasm_get_args` 或 `linux.get_thread_area` 算作 x64 Linux 系统调用。

### 3.2 返回

- 返回 `i64`；成功 `>=0`；失败 `-errno`（`-1..-4095`）。
- `-ENOSYS`（38）表示未收录/未实现；`-EOPNOTSUPP`（95）表示调用在子集内但
  该对象/模式不支持此操作。两者不混用。
- 浮点/CPU 状态不通过返回值传递。
- `exit`、`exit_group`、成功的 `execve` 不返回。

### 3.3 错误码

错误码就是 x86_64 Linux errno 数值，完整表如下（没有 41、58）：

| 值 | 名称 |
|---|---|
| 1 | `EPERM` |
| 2 | `ENOENT` |
| 3 | `ESRCH` |
| 4 | `EINTR` |
| 5 | `EIO` |
| 6 | `ENXIO` |
| 7 | `E2BIG` |
| 8 | `ENOEXEC` |
| 9 | `EBADF` |
| 10 | `ECHILD` |
| 11 | `EAGAIN` |
| 12 | `ENOMEM` |
| 13 | `EACCES` |
| 14 | `EFAULT` |
| 15 | `ENOTBLK` |
| 16 | `EBUSY` |
| 17 | `EEXIST` |
| 18 | `EXDEV` |
| 19 | `ENODEV` |
| 20 | `ENOTDIR` |
| 21 | `EISDIR` |
| 22 | `EINVAL` |
| 23 | `ENFILE` |
| 24 | `EMFILE` |
| 25 | `ENOTTY` |
| 26 | `ETXTBSY` |
| 27 | `EFBIG` |
| 28 | `ENOSPC` |
| 29 | `ESPIPE` |
| 30 | `EROFS` |
| 31 | `EMLINK` |
| 32 | `EPIPE` |
| 33 | `EDOM` |
| 34 | `ERANGE` |
| 35 | `EDEADLK` |
| 36 | `ENAMETOOLONG` |
| 37 | `ENOLCK` |
| 38 | `ENOSYS` |
| 39 | `ENOTEMPTY` |
| 40 | `ELOOP` |
| 42 | `ENOMSG` |
| 43 | `EIDRM` |
| 44 | `ECHRNG` |
| 45 | `EL2NSYNC` |
| 46 | `EL3HLT` |
| 47 | `EL3RST` |
| 48 | `ELNRNG` |
| 49 | `EUNATCH` |
| 50 | `ENOCSI` |
| 51 | `EL2HLT` |
| 52 | `EBADE` |
| 53 | `EBADR` |
| 54 | `EXFULL` |
| 55 | `ENOANO` |
| 56 | `EBADRQC` |
| 57 | `EBADSLT` |
| 59 | `EBFONT` |
| 60 | `ENOSTR` |
| 61 | `ENODATA` |
| 62 | `ETIME` |
| 63 | `ENOSR` |
| 64 | `ENONET` |
| 65 | `ENOPKG` |
| 66 | `EREMOTE` |
| 67 | `ENOLINK` |
| 68 | `EADV` |
| 69 | `ESRMNT` |
| 70 | `ECOMM` |
| 71 | `EPROTO` |
| 72 | `EMULTIHOP` |
| 73 | `EDOTDOT` |
| 74 | `EBADMSG` |
| 75 | `EOVERFLOW` |
| 76 | `ENOTUNIQ` |
| 77 | `EBADFD` |
| 78 | `EREMCHG` |
| 79 | `ELIBACC` |
| 80 | `ELIBBAD` |
| 81 | `ELIBSCN` |
| 82 | `ELIBMAX` |
| 83 | `ELIBEXEC` |
| 84 | `EILSEQ` |
| 85 | `ERESTART` |
| 86 | `ESTRPIPE` |
| 87 | `EUSERS` |
| 88 | `ENOTSOCK` |
| 89 | `EDESTADDRREQ` |
| 90 | `EMSGSIZE` |
| 91 | `EPROTOTYPE` |
| 92 | `ENOPROTOOPT` |
| 93 | `EPROTONOSUPPORT` |
| 94 | `ESOCKTNOSUPPORT` |
| 95 | `EOPNOTSUPP` |
| 96 | `EPFNOSUPPORT` |
| 97 | `EAFNOSUPPORT` |
| 98 | `EADDRINUSE` |
| 99 | `EADDRNOTAVAIL` |
| 100 | `ENETDOWN` |
| 101 | `ENETUNREACH` |
| 102 | `ENETRESET` |
| 103 | `ECONNABORTED` |
| 104 | `ECONNRESET` |
| 105 | `ENOBUFS` |
| 106 | `EISCONN` |
| 107 | `ENOTCONN` |
| 108 | `ESHUTDOWN` |
| 109 | `ETOOMANYREFS` |
| 110 | `ETIMEDOUT` |
| 111 | `ECONNREFUSED` |
| 112 | `EHOSTDOWN` |
| 113 | `EHOSTUNREACH` |
| 114 | `EALREADY` |
| 115 | `EINPROGRESS` |
| 116 | `ESTALE` |
| 117 | `EUCLEAN` |
| 118 | `ENOTNAM` |
| 119 | `ENAVAIL` |
| 120 | `EISNAM` |
| 121 | `EREMOTEIO` |
| 122 | `EDQUOT` |
| 123 | `ENOMEDIUM` |
| 124 | `EMEDIUMTYPE` |
| 125 | `ECANCELED` |
| 126 | `ENOKEY` |
| 127 | `EKEYEXPIRED` |
| 128 | `EKEYREVOKED` |
| 129 | `EKEYREJECTED` |
| 130 | `EOWNERDEAD` |
| 131 | `ENOTRECOVERABLE` |
| 132 | `ERFKILL` |
| 133 | `EHWPOISON` |

## 4. 收录的系统调用（v0 子集）

下表就是 v0 的完整子集；没列出的调用返回 `-ENOSYS`。参数/返回值都是
x64 语义，不是 wasm32 asm-generic 语义。

| nr | syscall | 参数（64-bit 字，按 c6os-linux-abi/x64） | 成功返回 | 说明 |
|---|---|---|---|---|
| 188 | setxattr | path,name,value,size,flags | 0 / -errno |  |
| 189 | lsetxattr | path,name,value,size,flags | 0 / -errno |  |
| 190 | fsetxattr | fd,name,value,size,flags | 0 / -errno |  |
| 191 | getxattr | path,name,value,size | size / -errno |  |
| 192 | lgetxattr | path,name,value,size | size / -errno |  |
| 193 | fgetxattr | fd,name,value,size | size / -errno |  |
| 194 | listxattr | path,list,size | size / -errno |  |
| 195 | llistxattr | path,list,size | size / -errno |  |
| 196 | flistxattr | fd,list,size | size / -errno |  |
| 197 | removexattr | path,name | 0 / -errno |  |
| 198 | lremovexattr | path,name | 0 / -errno |  |
| 199 | fremovexattr | fd,name | 0 / -errno |  |
| 79 | getcwd | buf,size | 长度 / -errno | 含结尾 NUL；空间不足 -ERANGE |
| 32 | dup | oldfd | newfd / -errno |  |
| 292 | dup3 | oldfd,newfd,flags | newfd / -errno | flags 只允许 O_CLOEXEC |
| 72 | fcntl | fd,cmd,arg | 命令相关 / -errno | F_DUPFD/F_GETFD/F_SETFD/F_GETFL/F_SETFL 等 |
| 16 | ioctl | fd,request,arg | 请求相关 / -errno | 只支持 tty/termios/winsize/网络接口查询；未知 -ENOTTY |
| 73 | flock | fd,operation | 0 / -errno | LOCK_SH/EX/UN/NB |
| 258 | mkdirat | dirfd,path,mode | 0 / -errno |  |
| 263 | unlinkat | dirfd,path,flags | 0 / -errno | AT_REMOVEDIR 删除目录 |
| 266 | symlinkat | target,newdirfd,linkpath | 0 / -errno |  |
| 264 | renameat | olddirfd,oldpath,newdirfd,newpath | 0 / -errno |  |
| 76 | truncate | path,length | 0 / -errno | length 是 64-bit |
| 77 | ftruncate | fd,length | 0 / -errno | length 是 64-bit |
| 269 | faccessat | dirfd,path,mode,flags | 0 / -errno |  |
| 80 | chdir | path | 0 / -errno |  |
| 81 | fchdir | fd | 0 / -errno |  |
| 268 | fchmodat | dirfd,path,mode,flags | 0 / -errno |  |
| 260 | fchownat | dirfd,path,uid,gid,flags | 0 / -errno |  |
| 2 | open | path,flags,mode | fd / -errno | 等价 openat(AT_FDCWD,path,flags,mode) |
| 257 | openat | dirfd,path,flags,mode | fd / -errno |  |
| 3 | close | fd | 0 / -errno |  |
| 293 | pipe2 | fds,flags | 0 / -errno | fds 是 guest 内 int[2] |
| 217 | getdents64 | fd,buf,count | 字节数 / -errno | linux_dirent64 布局 |
| 8 | lseek | fd,offset,whence | 新偏移 / -errno | offset 是 64-bit；x64 不用 _llseek |
| 0 | read | fd,buf,count | 字节数 / -errno |  |
| 1 | write | fd,buf,count | 字节数 / -errno |  |
| 19 | readv | fd,iov,iovcnt | 字节数 / -errno | iov 项 16 字节 |
| 20 | writev | fd,iov,iovcnt | 字节数 / -errno | iov 项 16 字节 |
| 271 | ppoll | fds,nfds,timespec,sigmask,sigsetsize | 就绪数 / -errno | timespec 16 字节；超时指针可为 NULL |
| 267 | readlinkat | dirfd,path,buf,size | 字节数 / -errno | 不追加 NUL |
| 262 | newfstatat | dirfd,path,stat,flags | 0 / -errno | struct stat 144 字节；AT_SYMLINK_NOFOLLOW |
| 5 | fstat | fd,stat | 0 / -errno | struct stat 144 字节 |
| 74 | fsync | fd | 0 / -errno |  |
| 75 | fdatasync | fd | 0 / -errno |  |
| 280 | utimensat | dirfd,path,timespec[2],flags | 0 / -errno | timespec 16 字节；times 可为 NULL |
| 60 | exit | status | 不返回 |  |
| 231 | exit_group | status | 不返回 |  |
| 218 | set_tid_address | tidptr | tid |  |
| 273 | set_robust_list | head,len | 0 / -errno |  |
| 274 | get_robust_list | pid,head,size | 0 / -errno |  |
| 228 | clock_gettime | clockid,timespec | 0 / -errno | timespec 16 字节 |
| 103 | syslog | type,buf,len | 字节数 / -errno | 读取 wasm-linux 内核日志环 |
| 24 | sched_yield | 无 | 0 | 单进程模型 |
| 62 | kill | pid,sig | 0 / -errno |  |
| 200 | tkill | tid,sig | 0 / -errno |  |
| 234 | tgkill | tgid,tid,sig | 0 / -errno |  |
| 13 | rt_sigaction | sig,act,old,sigsetsize | 0 / -errno | act 是 x64 `struct sigaction`；sigsetsize=8 |
| 14 | rt_sigprocmask | how,set,old,sigsetsize | 0 / -errno | set 是 x64 内核 sigset（8 字节） |
| 63 | uname | utsname | 0 / -errno | struct utsname 390 字节 |
| 96 | gettimeofday | timeval,tz | 0 / -errno | struct timeval 16 字节 |
| 39 | getpid | 无 | pid |  |
| 110 | getppid | 无 | ppid |  |
| 102 | getuid | 无 | 0 |  |
| 107 | geteuid | 无 | 0 |  |
| 104 | getgid | 无 | 0 |  |
| 108 | getegid | 无 | 0 |  |
| 115 | getgroups | size,list | 组数（0）/ -errno | size<0 → -EINVAL；list 非空时校验 size×4 可写 |
| 118 | getresuid | ruid,euid,suid | 0 / -errno | 三个可空 u32 输出指针，均写 0 |
| 120 | getresgid | rgid,egid,sgid | 0 / -errno | 同上 |
| 186 | gettid | 无 | tid |  |
| 99 | sysinfo | buf | 0 / -errno | struct sysinfo 112 字节 |
| 41 | socket | domain,type,protocol | fd / -errno | AF_INET/AF_UNIX；客户端模型，无 listen/accept |
| 53 | socketpair | domain,type,protocol,fds | 0 / -errno | AF_UNIX 全双工内存 fd |
| 49 | bind | fd,addr,addrlen | 0 / -errno | 仅 AF_INET 回环/桥接模型 |
| 42 | connect | fd,addr,addrlen | 0 / -errno | AF_INET 客户端；无 relay 时 -ENETUNREACH |
| 51 | getsockname | fd,addr,addrlen | 0 / -errno |  |
| 52 | getpeername | fd,addr,addrlen | 0 / -errno |  |
| 44 | sendto | fd,buf,len,flags,addr,addrlen | 字节数 / -errno |  |
| 45 | recvfrom | fd,buf,len,flags,addr,addrlen | 字节数 / -errno |  |
| 54 | setsockopt | fd,level,optname,optval,optlen | 0 / -errno | 有限选项（TCP_NODELAY/SO_KEEPALIVE/SO_RCVTIMEO/SO_SNDTIMEO）；其余 -ENOPROTOOPT |
| 55 | getsockopt | fd,level,optname,optval,optlen | 0 / -errno | SO_ERROR 等 |
| 48 | shutdown | fd,how | 0 / -errno |  |
| 46 | sendmsg | fd,msghdr,flags | 字节数 / -errno | msghdr 56 字节；无 ancillary data |
| 47 | recvmsg | fd,msghdr,flags | 字节数 / -errno | 无 ancillary data |
| 12 | brk | addr | 新 break / -errno | addr=0 查询 |
| 11 | munmap | addr,length | 0 / -errno |  |
| 59 | execve | path,argv,envp | 不返回 / -errno | 从 VFS 加载 wasm32 模块；不能执行 ELF |
| 9 | mmap | addr,length,prot,flags,fd,offset | 地址 / -errno | 仅 PROT_READ|PROT_WRITE、MAP_PRIVATE|MAP_ANONYMOUS、offset=0 |
| 158 | arch_prctl | code,addr | 0 / -errno | ARCH_SET_FS/ARCH_GET_FS 等；x64 TLS 入口 |
| 302 | prlimit64 | pid,resource,new_limit,old_limit | 0 / -errno | rlimit 16 字节 |
| 318 | getrandom | buf,buflen,flags | 字节数 / -errno |  |
| 439 | faccessat2 | dirfd,path,mode,flags | 0 / -errno |  |

### 4.1 未收录不等于永远不收录

v0 的边界只包含**现在能按 Linux 语义诚实实现**的调用。没有列出的调用
返回 `-ENOSYS`，而不是返回一个“看起来成功”的假结果。未收录分三类：

#### A. 可以后续补，属于工作量/优先级

`statx`（256 字节结构、mask 语义）、`statfs`/`fstatfs`（合成文件系统
统计）、`umask`（需要 VFS 真正记录进程 umask）、`poll`/`pselect6`/
`nanosleep`/`clock_nanosleep`、`epoll_create1`/`epoll_ctl`/`epoll_pwait`、
`eventfd2`、`timerfd_create`/`settime`/`gettime`、`signalfd4`、
`inotify_init1`/`add_watch`/`rm_watch`（需要 VFS 事件源）、
`recvmmsg`/`sendmmsg`、`accept4`（前提是 relay 增加入站监听）、
部分 `sendmsg`/`recvmsg` 控制消息（不含跨进程 fd 传递）。

这些不是 ABI 不允许，而是 v0 还没实现；补的时候必须按 x64 号/结构做，
不能用近似语义。

#### B. 需要 x64lang 软件 MMU / 线程运行时，但不是“纯 wasm 做不到”

x64lang 的每个客户机访存都经过 `@x64_addr(addr,width)`，这已经是软件 MMU
的入口。Chrome 的新能力（WebAssembly threads/shared memory/Atomics、JSPI
`WebAssembly.Suspending`/`WebAssembly.promising`、multi-memory）让下面这些
从“不可能”变成“可实现但要扩展运行时”：

- **文件 `mmap`/`MAP_FIXED`/`mprotect`**：在 `@x64_addr` 里维护页表/权限/
  COW；文件页从 VFS 读入；`mprotect` 改页表项，越权访问由软件 MMU 报
  `EFAULT`/`SIGSEGV` 路径。这是软件保护，不是 wasm 硬件页保护，但语义可以
  按 Linux 实现。
- **pthread/futex**：WebAssembly threads + shared memory + Atomics 可以支撑
  真正的共享地址空间、每线程栈/ TLS 和 `futex` 等待/唤醒；需要 COOP/COEP
  和浏览器 feature gate。
- **软件 MMU 本身不需要 JSPI**：地址翻译、权限检查、COW、页表切换都是
  `@x64_addr` 内的同步操作。只要缺页数据已经驻留（预读/宿主同步读），
  软件 MMU 可以把缺页处理完再返回，不需要挂起 wasm 栈。
- **JSPI 只在“缺页/阻塞必须异步等待”时需要**：`WebAssembly.Suspending`
  包装的 import 返回 Promise 时，整个 wasm 栈可以挂起；
  `WebAssembly.promising` 包装的导出返回 Promise。它适合异步 VFS/网络
  读页、`Atomics.waitAsync` 式 futex 等待。JSPI 只提供**挂起/恢复**，不提供
  **复制 continuation**，因此不能直接克隆一个栈。
- **软件 MMU 可以映射同一虚拟栈到不同物理页**：父/子进程可以用相同
  `rsp` 虚拟地址、指向不同物理页，栈内存因此可以独立；页表 COW、独立 ASID
  也都能做。但 fork 还要复制 fd 表/信号状态/凭据/cwd，以及**执行上下文**。
  这里的“栈”不是 guest 内存栈，而是 wasm/LLVM 调用栈：x64lang 的 guest
  寄存器在 `%x64.state`，guest 栈在内存，但当前 `call`/`ret` 仍映射到 wasm
  调用栈；只复制 guest 栈和页表，子进程无法重建父进程的 wasm 帧。把
  call/ret 改成显式返回栈/调度器，或做 checkpoint/replay，才能让 fork 从
  syscall 返回点继续。能做，但不能假装任意 `fork()` 都透明。
- **clone(CLONE_VM) 线程**比 fork 可行：共享地址空间下，软件 MMU 只需
  共享页表；每个线程要独立栈/TLS，WebAssembly threads/shared memory 可以
  承载。仍需线程调度、futex 和浏览器 feature gate。
- **listen/accept**：不是 MMU 问题；需要 relay 增加入站监听和连接转发。
- **ancillary data**：部分可做（凭证/时间戳），跨进程 `SCM_RIGHTS` 需要
  真正的 fd 表和进程模型。

这些能力属于 **x64lang 运行时 vNext**，不是当前 c6os-linux-abi v0 的已实现
子集；但不再把它们写成“架构上不可能”。

#### 关于 native 端口实现的超集

native 端口（目前是 x86_64）可以比 §4 实现更多调用（例如 `fork`/`clone`/
`ptrace`/`listen`/`accept`/`epoll`/`futex`），作为宿主后端能力保留。这些
超集调用必须同样按 x64 号、x64 参数顺序、x64 结构布局、真实语义实现，
不得返回假成功，也不构成第二套 ABI；guest 侧（wasm profile）仍只承诺 §4，
未收录调用返回 `-ENOSYS`。超集不是 §4 的一部分，guest 程序不得依赖它。

#### C. 多进程 IPC 语义缺失

`mq_*`、`shm*`、`msg*`、`sem*` 依赖跨进程共享内核对象。当前单进程模型
最多能做进程内模拟，但那样不是 Linux 语义；所以 v0 不收录，等进程模型
确定后再按真实语义补。

**原则**：收录一个调用就要能承担它的语义；不能承担的返回 `-ENOSYS`。
如果某个 Linux 应用依赖 B/C 类能力，它不是“源码改几行”的问题，而是
c6os 运行时还缺少对应模型。

### 4.2 适配层代答的调用（内核无行，语义由宿主 VFS/进程表提供）

下面的调用在 §4 的表里，但 `wasm_syscall`/`wasm_linux_abi` 目前没有对应
行：内核会把它们回成 `-ENOSYS`。它们在 `web/x64-alpine/web/adapter.mjs`
里直接答，答的对象就是内核自己也用的那个 ImageFs（`vfs.mjs`），所以
`stat(2)`/`statx(2)`/`getdents64(2)`/`read(2)` 看到的是同一份状态，不存在
两套记账：

| nr | syscall | 适配层实现 |
|---|---|---|
| 84 | rmdir | 转成 `unlinkat(AT_FDCWD, path, AT_REMOVEDIR)`，目录非空/不是目录的判定跟内核一致 |
| 86 / 265 | link / linkat | 在 VFS 表里给同一 inode 增加第二个名字：共享 `ino` 与数据，`st_nlink` 由表里同 `ino` 的行数算出（`nlinkOf`）；`linkat(AT_SYMLINK_FOLLOW)` 跟随源符号链接，`link(2)` 不跟 |
| 89 | readlink | 等价 `readlinkat(AT_FDCWD, …)`（内核已有 267） |
| 92 / 93 / 94 / 260 | chown / fchown / lchown / fchownat | 真的改 VFS 节点的 `st_uid`/`st_gid`（`-1` 表示该项不动，同 Linux）；镜像是单 uid（root）模型，所以没有“非 root 改属主”的 EPERM 场景 |
| 133 / 259 | mknod / mknodat | 建真实表行：`S_IFIFO` 与字符设备（带 `rdev`）。**打开 FIFO 返回 `-ENXIO`**：本 VFS 没有 FIFO 对端模型，把 FIFO 当普通空文件打开就是假成功 |
| 74 / 75 | fsync / fdatasync | 写(2)已把数据落到表里，没有第二级缓存或页缓存，所以对普通文件/目录回 0；对管道/设备回 `-EINVAL`（Linux 对 FIFO 也是 `EINVAL`） |
| 140 / 141 | getpriority / setpriority | 进程记录上的 nice 值（`fork`/`execve` 继承），`getpriority` 回 `20-nice`；PRIO_PROCESS/PGRP/USER 都在适配层的进程表上求值 |
| 135 | personality | 只记录并回旧值。c6os 没有第二套执行域/可执行格式，唯一可观测处是 `uname(2)` 的 `machine`：带 `PER_LINUX32`（0x8）时按 Linux 规则报 `i686`（`linux32 uname -m`）；其他 persona 位没有对应模型，因此不假装生效 |
| 235 / 261 | utimes / futimesat | 入参是 `struct timeval[2]`（不是 timespec），换算后按 `utimensat(2)` 落 mtime；时间为 NULL 表示“现在” |
| 63 | uname | 转发内核（内核填满六个字段），适配层只在 `PER_LINUX32` 时改写 `machine` |
| 280 | utimensat | `UTIME_NOW`/`UTIME_OMIT` 两个哨兵纳秒值按 Linux 处理（`0x3fffffff`/`0x3ffffffe`），不是当作非法 `nsec >= 1e9` |

同时，适配层在三个地方补齐了 Linux 语义，而不是让 guest 自己兜：

- **最低空闲描述符**：`open(2)`/`dup(2)` 返回最低的空闲号。内核的分配器从 3
  开始，0..2 的空洞永远不复用；而 BusyBox 的 `uniq FILE`/`zcat FILE` 会先
  `close(0)` 再等 `open` 回 0，然后读 fd 0。适配层把新 fd 下移（内核
  `dup2` 搬描述符 + `vfs.dupAssign` 同步表项），并用 `fstat(2)` 问内核
  “这个号空不空”，不做自己的记账。
- **阻塞式管道 I/O**：内核的 `read`/`write` 对空管道/满管道回 `-EAGAIN`，
  `poll` 接受 timeout 但立即返回。Linux 这三处都阻塞：适配层用 0 ms 内核
  poll 重测，每一轮跑其它 runnable 进程（管道对端、命令替换的子进程），
  再让出宿主时间片（`_schedWaitReady`），上限 `PAIR_BLOCK_MS`，信号可打断。
- **SIGPIPE**：管道写端没有读者时，Linux 先发 SIGPIPE 再让 `write` 回
  `-EPIPE`。适配层把信号排进内核，同时因为当前 payload 没有
  `__x64_host_signal_*` 入口（运行时不取信号），由适配层按默认动作终止该
  进程（记录成 `termSignal=SIGPIPE`，即 `WIFSIGNALED`），这样 `yes | head -n 2`
  和真机一样安静退出。

## 5. 参数与返回的补充规则

- `ioctl` 只支持 `TCGETS/TCSETS/TCSETSW/TCSETSF`、`TIOCGWINSZ/TIOCSWINSZ`、
  `SIOCGIFCONF/SIOCGIFFLAGS/SIOCGIFADDR/SIOCGIFNETMASK/SIOCGIFMTU/
  SIOCGIFHWADDR/SIOCGIFINDEX`；其他请求 `-ENOTTY`。

### 5.1 终端窗口尺寸是真的（TIOCGWINSZ / TIOCSWINSZ）

**规范**：`TIOCGWINSZ` 返回**宿主终端当前的真实几何**，不是编译期常量。
（2026-12-07 的 TUI 排版 bug：ABI 以前答写死的 24×80，TUI 按 80 列画对话框，
而渲染器的网格是页面给的真实列数，于是边框缺右边、列不对齐。）

宿主导入面（`env`，声明在 `abi/wasm-linux/wasm_syscall.c6`）：

| 导入 | 返回 | 含义 |
|---|---|---|
| `c6_wasm_winsize_rows()` | i32 | 当前行数；**`<=0` = 这个宿主没有终端** |
| `c6_wasm_winsize_cols()` | i32 | 当前列数；`<=0` 同上 |
| `c6_wasm_winsize_seq()` | i32 | 单调递增的 resize 序号；`0` = 宿主没有 resize 事件 |

- 浏览器里这三个值就是页面 SAB 的 `COLS`/`ROWS`/`RESIZE_SEQ`
  （`web/x64-alpine/web/tty-layout.mjs`；`page.js` 在 `term.onResize` 里写），
  `adapter.mjs` 的 `_winSize()`/`_winSizeSeq()` 读它。direct backend 下
  guest 的 `linux.syscall` 直接落到 `c6os.wasm`，这条导入是**唯一**能拿到
  真实几何的通道。
- 宿主答 `<=0`（node harness、没有 SAB、独立内核测试）时内核退回
  `WASM_WINSIZE_DEF_ROWS/COLS` = **24×80**。这条兜底是"确定的值"，不是答案：
  它保证 `ws_row/ws_col` 永远不为 0（`top` 之类拒绝 0 尺寸），也保证缺终端
  的宿主既不 trap 也不拿到 0×0。注意 wasm 的导入在 instantiate 阶段解析，
  没有"函数缺失"这种值 —— 所以"可选"指的是**值可选**：宿主必须给出这三个
  符号，但可以回答 0 表示"没有终端"。仓库内的每个宿主都给了
  （`adapter.mjs`，以及 `tools/wasm-run/*`、`tools/wasm-v4/*`、
  `tools/wasm-linux*/*`、`web/host-worker.js` 里的 harness `env`）。
- `TIOCSWINSZ` 记在**终端对象**上：wasm ABI 只有一个控制台（fd 0/1/2 背后的
  那个对象），所以 dup 出来的 fd 共享它；pty 对在 wasm 里是宿主 VFS 的普通
  对象，per-pair winsize 由 `linux/pty.c:210` 那套状态回答，语义相同。
  `ws_row==0 || ws_col==0` 是坏参数 → `-EINVAL`。之后 `TIOCGWINSZ` 返回 guest
  设的值，直到宿主 resize **作废**它（页面比 guest 的旧值新）。
- 页面 resize 通过 `winsize_seq` 变成 guest 的 `SIGWINCH`：内核在**每次 guest
  进 syscall** 时比较一次序号（不轮询、不装定时器），变了就按 `tiocswinsz` 的
  语义给 tty 的前台进程组投 `SIGWINCH`；wasm 页面还没有 `TIOCSPGRP` 模型
  （前台组通常没登记），这时投给**当前槽位**，也就是正在跑的那个 guest。
  适配层的 x64 guest 路径在同样的宿主 poll 点（guest syscall 入口、
  `__x64_host_signal_take/pending`）做同一件事（`adapter.mjs` 的
  `_raiseWinchIfResized`），所以在 `rt.signalStats.winch` 里能看到次数。
  两条路径都不忙等：没有 resize 就没有任何额外唤醒。
- 验收：`node web/x64-alpine/tests/check-winsize-node.mjs`（SAB 120×40 →
  guest `ioctl(0, TIOCGWINSZ)` 读到 **40 120**；resize → 30×90 → 45×100 →
  43×132，每次 resize 都取到 `SIGWINCH`）。
- `socket` 是客户端子集：`AF_INET`（客户端/回环）和 `AF_UNIX`；没有
  `listen/accept`。`sendmsg/recvmsg` 不处理控制消息。
- `mmap` 只接受 `PROT_READ|PROT_WRITE`、`MAP_PRIVATE|MAP_ANONYMOUS`、
  `offset=0`；其他模式 `-EINVAL`。`mprotect` 不在子集内：wasm 没有页保护，
  返回成功会是假保护。
- `execve` 只加载 VFS 内的 wasm32 模块；不能执行 ELF/x86_64。
- `rt_sigaction` 的 `act` 是 x64 的 `struct sigaction`；内核 `sigsetsize=8`，
  用户态 128 字节 sigset 由 libc 转换。
- 所有路径参数是 guest 内 NUL 结尾的 UTF-8 字节串。
- 所有 `*at` 调用支持 `AT_FDCWD`；未支持 flags 返回 `-EINVAL`。

## 6. 数据结构与常量（x86_64 布局）

本节固定 ABI 可见结构的 x64 字节布局。wasm32 上必须用 64-bit 槽承载这些
字段；不能用普通 32-bit `long`/指针结构体直接传给内核。

| 结构 | 大小 | 说明 |
|---|---:|---|
| `struct stat` | 144 | x64 `newfstatat`/`fstat` 的 `struct stat` |
| `struct timespec` | 16 | `tv_sec` 8 @0，`tv_nsec` 8 @8 |
| `struct timeval` | 16 | `tv_sec` 8 @0，`tv_usec` 8 @8 |
| `struct iovec` | 16 | `iov_base` 8 @0，`iov_len` 8 @8 |
| `struct pollfd` | 8 | `fd` 4 @0，`events` 2 @4，`revents` 2 @6 |
| `struct utsname` | 390 | 6×65 字节 |
| `struct rlimit` | 16 | 两个 64-bit |
| `struct sysinfo` | 112 | x64 `struct sysinfo` |
| `struct termios` | 36 | x64 内核 `TCGETS` 缓冲：4×u32@0/4/8/12、`c_line`@16、`c_cc[19]`@17；**不是** libc 的 60 字节结构（`c_ispeed`/`c_ospeed` 由 libc 自行转换） |
| `struct winsize` | 8 | `ws_row` u16@0、`ws_col` u16@2、`ws_xpixel` u16@4、`ws_ypixel` u16@6 |
| `struct sigaction` | 32 | x64 内核 `rt_sigaction` 缓冲：handler@0、flags@8、restorer@16、mask@24（sigsetsize=8）；**不是** libc 的 152 字节结构 |
| `struct linux_dirent64` | 变长 | `d_ino` u64@0、`d_off` u64@8、`d_reclen` u16@16、`d_type`@18、`d_name`@19 |
| `struct sockaddr_in` | 16 | family u16@0、port BE u16@2、addr BE u32@4、zero[8]@8 |
| `struct msghdr` | 56 | x64 `msghdr` |
| `struct rlimit64` | 16 | 两个 64-bit |

基本类型：`int`=4，`long`=8，`size_t`=8，`ssize_t`=8，`off_t`=8，
`time_t`=8，指针=8（wasm32 上也是 ABI 结构中的 8 字节槽）。所有多字节
字段小端、按 x64 对齐。

**内核缓冲 vs libc 结构**：本节固定的是 **syscall 缓冲布局**。libc 的用户态
结构（`struct termios` 60 字节、`struct sigaction` 152 字节、128 字节 sigset）
由 libc 在调用前后自行转换，不属于本 ABI。x64lang 提升的原生 x86_64 二进制
自带 libc，其 syscall 包装发出的就是内核缓冲，因此 c6os 必须按本表字节布局
应答，不能按 libc 结构布局。

## 7. 启动与执行环境

- 模块导出 `_start` 和 `memory`；宿主调用 `_start`。`_start` 的参数装载
  属于 loader 约定，不定义系统调用号。
- 没有 vDSO、ELF auxv、动态链接器、`LD_PRELOAD`、`dlopen`。
- 单进程模型；`getpid()` 由运行时分配；没有内核线程/pthread clone。
- 文件系统是宿主导出的 VFS；`/proc`、`/sys` 只提供真实实现的节点。
- 网络是 AF_INET 客户端/回环 + AF_UNIX；外部 TCP 由宿主 relay 承载，
  没有 relay 时返回真实错误；DNS 由 guest libc 配置决定。

## 8. 一致性要求

1. 第 4 节调用按 x86_64 Linux 号、参数顺序、返回约定工作；未列出 `-ENOSYS`。
2. 第 6 节结构按 x64 布局；不得用 wasm32 的 4 字节 `long`/指针重新布局。
3. 错误路径返回 Linux errno 负值；不得假成功。
4. 同一份 Linux 源码（只使用本子集）重新编译到目标架构后无需改代码；
   这是源码兼容，不是二进制兼容。
5. 私有扩展不得占用 x64 Linux 调用号；必须独立入口/命名空间。

## 9. 与完整 Linux/POSIX/libc 的区别

- c6os-linux-abi v0 不是完整 Linux ABI；是 x64 Linux ABI 的可验证子集。
- POSIX 是 libc API，不是内核 ABI；c6os 只承诺子集调用。
- libc 兼容取决于 libc 是否有对应架构的端口并按本 ABI 实现；glibc 的
  ELF/动态链接/NSS 不在本 ABI 内。
- 正确说法：**Linux 应用源码（只使用本子集）可以不改代码重编译到
  c6os；不是 x86_64 ELF/glibc 二进制兼容，也不是完整 POSIX。**

## 10. 全项目 ABI 统一策略

c6os-linux-abi 是**唯一的 guest 可见系统调用 ABI**，基准固定为 x86_64
Linux ABI。

| 表面 | 统一后的角色 |
|---|---|
| wasm32 guest syscall | `linux.syscall`，x64 号/参数/返回/结构 |
| native x86_64/aarch64 c6os 源码 | 同一套语义；入口层把 x64 规范号翻译为宿主调用 |
| `env.uya_wasm_syscall` / `env.uya_win_*` | 旧 uya-agent 专用表面，**弃用**；只能做过渡适配器 |
| `env.c6_wasm_*`（c6os.wasm 宿主 import） | 内核与宿主之间的宿主服务接口，不是 Linux syscall ABI；内部保留 |
| `linux.fork` | 扩展入口，独立命名；不占 Linux 号，不冒充 `clone` |
| `linux.get_thread_area` / `wasm_get_args` | **不在本 ABI**；wasm loader/TLS 扩展，独立命名空间 |

规则：

1. `include/c6os-linux-abi/c6os_linux_abi.h` 是唯一号表来源；`LX_SYS_*`、
   `WASM_LX_SYS_*`、`__NR_*` 只能引用/生成，不得各写一套。
2. guest 结构按第 6 节 x64 布局；native 入口按同布局翻译，不按宿主 `long`。
3. 所有入口返回 `>=0` 或 `-errno`；不支持 `-ENOSYS`。
4. c6os 扩展独立入口/独立编号空间，不混入 Linux 号。
5. 所有 guest 产物必须通过 `tools/c6os-linux-abi/check-tables.mjs` 和
   `check-probe.mjs`；新增 wasm guest 只允许 `linux.syscall`。
6. native x86_64 的“外部 Linux x86_64 ELF 兼容”不是本 ABI 承诺；旧号入口
   只能作为兼容后端，不是第二套 ABI。

过渡顺序：先把 wasm guest 全部改为 x64 `linux.syscall`（uya-agent、BusyBox、
Alpine 用户态），再把 native 入口号表切到同一来源，最后删除旧
`uya_wasm_syscall`/`uya_win_*` guest 路径。**asm-generic 号表只作为迁移期
兼容后端，不是 c6os-linux-abi。**

## 11. x64lang 转换层

普通 wasm32 C 的 ILP32 结构体**不是** c6os-linux-abi 结构体，也不得直接作为
系统调用参数。这个差异不在 c6os 宿主里手写转换，而是交给 **x64lang**：

- x64lang 把 **x86_64 Linux 程序**提升为 wasm32 模块；guest 的内存模型和所有
  ABI 结构（`stat`、`timespec`、`iovec`、`msghdr`、`sigaction`…）保持
  **x86_64 布局**，不会退化成 wasm32 C 的 ILP32 布局。
- x64lang 运行时把 guest 地址经 `x64_addr()` 翻成 wasm 线性内存偏移后，按
  **x64 号、x64 参数顺序、x64 返回值**调用 `linux.syscall`；c6os 宿主看到的
  已经是规范 ABI 字节，不负责猜“这是普通 wasm32 结构还是 x64 结构”。
- 因此转换职责是：**编译器/提升器（x64lang）负责布局，c6os 运行时就只实现
  c6os-linux-abi**。c6os 不提供把普通 wasm32 C 结构偷换成 ABI 结构的隐式魔法。
- 只有旧 wasm32 C 程序（用 asm-generic 号/ILP32 结构）才需要迁移；迁移目标
  是重新编译/提升到 x64 ABI，而不是把 ILP32 结构写进规范。

这条边界保证“同号、同参数顺序、同返回、同结构布局”在实现上只有一份：
x64 布局；x64lang 是把它带进 wasm 的转换器。
