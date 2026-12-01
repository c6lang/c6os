# c6os-linux-abi 标准 v0

**状态：规范（normative）。** 本文只定义 c6os-linux-abi 本身：它收录哪些 Linux
系统调用、参数如何传、返回什么、错误码是什么，以及它与 Linux ABI、POSIX、
libc 的兼容边界。实现进度、路线图和构建步骤不写在这里。

## 1. 定义

c6os-linux-abi 是 **Linux ABI 的一个严格子集**，不是另一套 ABI：

- 对本文收录的每个系统调用，**编号、参数顺序、参数宽度、返回约定、结构体
  布局、errno 取值与 Linux wasm32 ABI 完全一致**。
- 不重新编号，不改参数，不改结构体字段，不用“看起来像”的假实现。
- 本文没收录的系统调用 **不提供**；调用必须返回 `-ENOSYS`。不得用别的
  系统调用冒充它的语义。
- 任何 c6os 私有扩展都不属于 c6os-linux-abi，不得占用 Linux 的调用号。

“兼容 Linux ABI”在本文中始终是这个意思：**c6os 的调用是 Linux 调用的
子集，Linux 源码不需要为了 c6os 改写**；不是指 c6os 实现了完整 Linux，
也不是指 Linux 二进制可以直接加载。

## 2. 兼容边界（Linux / POSIX / libc）

| 层 | 是否兼容 | 准确含义 |
|---|---|---|
| Linux 内核 syscall ABI | **是，子集** | 本文收录的调用与 Linux wasm32 的号、参数、返回、结构、errno 一致 |
| Linux UAPI 头文件/结构体 | **源码兼容** | 用 Linux/musl wasm32 头文件按同一布局编译；不另造一套结构 |
| Linux/POSIX **源码** | **有条件兼容** | 只使用本文子集的源码，换 wasm32 目标重新编译即可，不改代码 |
| POSIX **API** | **部分** | POSIX 是 libc 层 API；只有 libc 最终落到本文子集且语义覆盖的函数可用 |
| libc **ABI** | **不自动兼容** | c6os 不定义 libc ABI；glibc 没有 wasm32 端口，现有 Linux `.so` 不能加载 |
| Linux 原生 ELF 二进制 | **否** | 必须用 wasm32 目标重新编译；不是 ELF/x86_64 二进制兼容 |
| wasm32-linux 二进制 | **是** | 只导入 `linux.syscall`/`linux.get_thread_area` 的 wasm32 模块 |

因此：

- **Linux 内核**是超集。本文的每个调用都是合法 Linux 调用。
- **Linux 应用源码**只要只使用本文子集，就可以用 musl wasm32 重新编译，
  **源码不改**；这是本 ABI 的保证。
- **POSIX/libc** 不是自动兼容。POSIX 函数可能使用多个 syscall；其中任何一个
  不在子集，libc 包装层就会失败（通常是 `ENOSYS`），不能承诺“整个 libc 可用”。
- **glibc / 动态链接 / dlopen / NSS / 本地化**不在本 ABI 内；参考 libc 是
  **musl wasm32 静态链接**。
- **libc 的 `errno` 变量**是 libc 实现细节；本 ABI 只规定内核返回值是
  `-errno`，由 libc 转成 `errno`。

## 3. 调用约定

### 3.1 入口

wasm32 profile 的唯一系统调用入口是：

```text
linux.syscall(nr: i32, a1: i32, a2: i32, a3: i32, a4: i32, a5: i32, a6: i32) -> i32
```

- `nr` 是 **asm-generic 的 Linux 系统调用号**，无符号 32-bit 解释。
- `a1..a6` 是 **6 个 32-bit 字**，按 Linux 该调用的参数顺序位置传入。
- 字节序：小端。
- guest 指针是 **wasm 线性内存内的 32-bit 偏移**，不是宿主地址；宿主必须
  检查 `[ptr, ptr+len)` 不越界，越界返回 `-EFAULT`。
- 64-bit 参数不是统一“拆两个寄存器”：按 Linux 该调用的具体约定传。
  例如 `_llseek(fd, high, low, result_ptr, whence)` 用两个 32-bit 字加结果
  指针；`truncate/ftruncate` 的长度用 low/high 两个 32-bit 字。
- 不使用 WASI；不使用 `env.*`；不把 Win32 控制台 ABI 当作 Linux ABI。

`linux.get_thread_area() -> i32` 是配套的 wasm32 TLS 入口：返回 musl 线程
指针（guest 地址）；`linux.get_thread_area` 不是 Linux 系统调用号，是 wasm
模块的导入名。

### 3.2 返回

- 返回类型是一个 **32-bit 有符号值**。
- 成功：`>= 0`；具体含义按 Linux（字节数、fd、地址、0 等）。
- 失败：`-errno`，范围 `-1 .. -4095`。**没有第二个错误返回值，也不使用
  wasm 异常或 `errno` 全局变量作为内核 ABI。**
- 未收录/未实现：`-ENOSYS`（38）。不支持的操作使用 Linux 对应的错误，
  例如 `-EOPNOTSUPP`（95）、`-ENOTTY`（25）、`-EINVAL`（22）。
- 不返回的系统调用：`exit`、`exit_group`、成功的 `execve`。
- 部分成功不会被伪装成完整成功；实现只能返回 Linux 允许的错误。

### 3.3 错误码

错误码就是 Linux 的 errno 数值。子集内调用只能返回下列值中 Linux 允许的
那些；完整表如下（`1..133`，没有 `41`，`58`）：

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

`ENOSYS` 表示“这个 ABI 版本不提供该调用”；`EOPNOTSUPP` 表示“调用在子集内，
但此对象/模式不支持该操作”。两者不能混用。

## 4. 收录的系统调用（v0 子集）

下表就是 v0 的完整子集。**没列出的 Linux 系统调用一律不提供，返回
`-ENOSYS`。** 参数列是 guest 侧 32-bit 字，不是宿主 JS 参数；返回列中的
`-errno` 表示第 3.3 节的负错误码。

| nr | syscall | 参数（guest 32-bit 字，按 Linux wasm32 ABI） | 成功返回 | 说明 |
|---|---|---|---|---|
| 5 | setxattr | path,name,value,size,flags | 0 / -errno | host 文件系统不支持 xattr 时 -ENOTSUP |
| 6 | lsetxattr | path,name,value,size,flags | 0 / -errno | 同 setxattr |
| 7 | fsetxattr | fd,name,value,size,flags | 0 / -errno | 同 setxattr |
| 8 | getxattr | path,name,value,size | size / -errno | 无属性时 -ENODATA |
| 9 | lgetxattr | path,name,value,size | size / -errno | 同 getxattr |
| 10 | fgetxattr | fd,name,value,size | size / -errno | 同 getxattr |
| 11 | listxattr | path,list,size | size / -errno | 无属性时返回 0 |
| 12 | llistxattr | path,list,size | size / -errno | 同 listxattr |
| 13 | flistxattr | fd,list,size | size / -errno | 同 listxattr |
| 14 | removexattr | path,name | 0 / -errno | 无属性时 -ENODATA |
| 15 | lremovexattr | path,name | 0 / -errno | 同 removexattr |
| 16 | fremovexattr | fd,name | 0 / -errno | 同 removexattr |
| 17 | getcwd | buf,size | 长度 / -errno | 含结尾 NUL；空间不足 -ERANGE |
| 23 | dup | oldfd | newfd / -errno |  |
| 24 | dup3 | oldfd,newfd,flags | newfd / -errno | flags 只允许 O_CLOEXEC |
| 25 | fcntl | fd,cmd,arg | 命令相关 / -errno | F_DUPFD/F_GETFD/F_SETFD/F_GETFL/F_SETFL 等 |
| 29 | ioctl | fd,request,arg | 请求相关 / -errno | 只支持 tty/termios/winsize/网络接口查询；未知 -ENOTTY |
| 32 | flock | fd,operation | 0 / -errno | LOCK_SH/EX/UN/NB |
| 34 | mkdirat | dirfd,path,mode | 0 / -errno |  |
| 35 | unlinkat | dirfd,path,flags | 0 / -errno | AT_REMOVEDIR 删除目录 |
| 36 | symlinkat | target,newdirfd,linkpath | 0 / -errno |  |
| 38 | renameat | olddirfd,oldpath,newdirfd,newpath | 0 / -errno |  |
| 45 | truncate | path,length_low,length_high | 0 / -errno | wasm32 下 64-bit 长度按低/高两个 32-bit 字传入 |
| 46 | ftruncate | fd,length_low,length_high | 0 / -errno | 同 truncate |
| 48 | faccessat | dirfd,path,mode,flags | 0 / -errno |  |
| 49 | chdir | path | 0 / -errno |  |
| 50 | fchdir | fd | 0 / -errno |  |
| 53 | fchmodat | dirfd,path,mode,flags | 0 / -errno |  |
| 54 | fchownat | dirfd,path,uid,gid,flags | 0 / -errno | uid/gid 目前不改变权限模型 |
| 56 | openat | dirfd,path,flags,mode | fd / -errno |  |
| 57 | close | fd | 0 / -errno |  |
| 59 | pipe2 | fds,flags | 0 / -errno | fds 是 guest 内 int[2] |
| 61 | getdents64 | fd,buf,count | 字节数 / -errno | linux_dirent64 布局 |
| 62 | _llseek | fd,offset_high,offset_low,result,whence | 0 / -errno | 结果 64-bit 写入 result；不是 lseek(2) 的 6 参数包装 |
| 63 | read | fd,buf,count | 字节数 / -errno |  |
| 64 | write | fd,buf,count | 字节数 / -errno |  |
| 65 | readv | fd,iov,iovcnt | 字节数 / -errno | iov 项 8 字节 |
| 66 | writev | fd,iov,iovcnt | 字节数 / -errno | iov 项 8 字节 |
| 73 | ppoll | fds,nfds,timespec32,sigmask,sigsetsize | 就绪数 / -errno | timespec32 8 字节；超时指针可为 NULL |
| 78 | readlinkat | dirfd,path,buf,size | 字节数 / -errno | 不追加 NUL |
| 79 | newfstatat | dirfd,path,kstat,flags | 0 / -errno | 不跟随符号链接时 AT_SYMLINK_NOFOLLOW |
| 80 | fstat | fd,kstat | 0 / -errno | struct kstat 104 字节 |
| 82 | fsync | fd | 0 / -errno |  |
| 83 | fdatasync | fd | 0 / -errno |  |
| 88 | utimensat | dirfd,path,timespec32[2],flags | 0 / -errno | time32 布局；times 可为 NULL |
| 93 | exit | status | 不返回 | 进程退出 |
| 94 | exit_group | status | 不返回 | 同 exit |
| 96 | set_tid_address | tidptr | tid | 为线程清理记录地址 |
| 99 | set_robust_list | head,len | 0 / -errno | 不跟踪 robust list，只接受 ABI |
| 100 | get_robust_list | pid,head,size | 0 / -errno | 返回空/最小状态 |
| 113 | clock_gettime | clockid,timespec32 | 0 / -errno | timespec32 8 字节 |
| 116 | syslog | type,buf,len | 字节数 / -errno | 读取 wasm-linux 内核日志环 |
| 124 | sched_yield | 无 | 0 | 单进程模型，始终成功 |
| 129 | kill | pid,sig | 0 / -errno | 单进程/父子进程；不支持的 pid 组返回 ESRCH |
| 130 | tkill | tid,sig | 0 / -errno | 同 kill，按 tid |
| 131 | tgkill | tgid,tid,sig | 0 / -errno | 同 kill |
| 134 | rt_sigaction | sig,act,old,sigsetsize | 0 / -errno | 内核 k_sigaction 24 字节；sigsetsize 8 |
| 135 | rt_sigprocmask | how,set,old,sigsetsize | 0 / -errno | 内核 sigset 8 字节 |
| 160 | uname | utsname | 0 / -errno | struct utsname 390 字节 |
| 169 | gettimeofday | timeval,tz | 0 / -errno | struct timeval 16 字节（time_t 64） |
| 172 | getpid | 无 | pid |  |
| 173 | getppid | 无 | ppid |  |
| 174 | getuid | 无 | 0 |  |
| 175 | geteuid | 无 | 0 |  |
| 176 | getgid | 无 | 0 |  |
| 177 | getegid | 无 | 0 |  |
| 178 | gettid | 无 | tid |  |
| 179 | sysinfo | buf | 0 / -errno | struct sysinfo 312 字节 |
| 198 | socket | domain,type,protocol | fd / -errno | AF_INET/AF_UNIX；客户端模型，无 listen/accept |
| 199 | socketpair | domain,type,protocol,fds | 0 / -errno | AF_UNIX 全双工内存 fd |
| 200 | bind | fd,addr,addrlen | 0 / -errno | 仅 AF_INET 回环/桥接模型 |
| 203 | connect | fd,addr,addrlen | 0 / -errno | AF_INET 客户端；无 relay 时 -ENETUNREACH |
| 204 | getsockname | fd,addr,addrlen | 0 / -errno |  |
| 205 | getpeername | fd,addr,addrlen | 0 / -errno |  |
| 206 | sendto | fd,buf,len,flags,addr,addrlen | 字节数 / -errno |  |
| 207 | recvfrom | fd,buf,len,flags,addr,addrlen | 字节数 / -errno |  |
| 208 | setsockopt | fd,level,optname,optval,optlen | 0 / -errno | 只接受影响缓冲/保活的少数选项；其余 -EOPNOTSUPP |
| 209 | getsockopt | fd,level,optname,optval,optlen | 0 / -errno | SO_ERROR 等有限选项 |
| 210 | shutdown | fd,how | 0 / -errno |  |
| 211 | sendmsg | fd,msghdr,flags | 字节数 / -errno | 无 ancillary data；控制消息 -EOPNOTSUPP |
| 212 | recvmsg | fd,msghdr,flags | 字节数 / -errno | 无 ancillary data |
| 214 | brk | addr | 新 break / -errno | addr=0 查询当前 break |
| 215 | munmap | addr,length | 0 / -errno | 只释放本 ABI 的 mmap 区域 |
| 221 | execve | path,argv,envp | 不返回 / -errno | 从 VFS 加载 wasm32-linux 模块；不支持 ELF/shebang 之外的宿主可执行 |
| 222 | mmap | addr,length,prot,flags,fd,offset_low | 地址 / -errno | 仅 PROT_READ|PROT_WRITE、MAP_PRIVATE|MAP_ANONYMOUS、offset=0 |
| 226 | mprotect | addr,length,prot | 0 / -errno | wasm 无页保护；仅做范围记账 |
| 244 | set_thread_area | addr | 0 / -errno | 设置 wasm32 TLS 线程指针 |
| 245 | wasm_get_args | buf,cap | 总字节数 / -E2BIG | wasm32 专有；布局见 §6 |
| 260 | wait4 | pid,status,options,rusage | pid / -errno | 只支持本 wasm 进程树的子进程 |
| 261 | prlimit64 | pid,resource,new_limit,old_limit | 0 / -errno | rlimit64 16 字节 |
| 278 | getrandom | buf,buflen,flags | 字节数 / -errno |  |
| 403 | clock_gettime64 | clockid,timespec64 | 0 / -errno | timespec64 16 字节 |
| 412 | utimensat_time64 | dirfd,path,timespec64[2],flags | 0 / -errno | time64 布局；times 可为 NULL |
| 414 | ppoll_time64 | fds,nfds,timespec64,sigmask,sigsetsize | 就绪数 / -errno | timespec64 16 字节 |
| 439 | faccessat2 | dirfd,path,mode,flags | 0 / -errno |  |

### 4.1 明确未收录（调用返回 -ENOSYS）

`readlink`/`link`/`mknod` 的非 `*at` 变体、`listen`、`accept`/`accept4`、
`statx`、`clone`、`fork`/`vfork` 的 syscall 形式、`nanosleep`、
`clock_nanosleep`、`futex`、`poll`（用 `ppoll`）、`select`/`pselect6`、
`epoll_*`、`eventfd2`、`timerfd_*`、`signalfd4`、`inotify_*`、`getrlimit`/
`setrlimit`（用 `prlimit64`）、`getrusage`、`umask`、`statfs`/`fstatfs`、
`mount`/`umount2`、`socket` 的 `listen/accept` 服务端模型、`sendmsg/recvmsg`
的 ancillary data、`mmap` 的文件映射/`MAP_FIXED`、`mprotect` 的真实页保护、
`io_uring_*`、`bpf`、`perf_event_open`、`userfaultfd`、`keyctl`、`mq_*`、
`shm*`、`msg*`、`sem*`。

这不是“Linux 全兼容”的清单；它是 **v0 已承诺的子集**。

## 5. 返回与参数的补充规则

- `openat` 的 `mode` 只在带 `O_CREAT`/`O_TMPFILE` 时有意义；flag 按 Linux
  的 `O_*` 数值，未知/不支持组合返回 `-EINVAL`。
- `fcntl` 支持 `F_DUPFD`、`F_GETFD`、`F_SETFD`、`F_GETFL`、`F_SETFL` 等
  子集；未支持命令返回 `-EINVAL` 或 `-ENOSYS`，按 Linux 语义。
- `ioctl` 只支持第 6.6 节列出的请求；其他请求返回 `-ENOTTY`，不假装成功。
- `socket` 系列是 **客户端子集**：`AF_INET`/`AF_UNIX`，没有 `listen/accept`；
  `sendmsg/recvmsg` 不处理控制消息，遇到 ancillary data 返回 `-EOPNOTSUPP`。
- `mmap` 只接受 `PROT_READ|PROT_WRITE`、`MAP_PRIVATE|MAP_ANONYMOUS`、
  `offset=0`；其他模式返回 `-EINVAL`。`mprotect` 只记范围，wasm 没有页保护。
- `execve` 只加载 VFS 中的 wasm32-linux 模块；不能执行 ELF/x86_64 程序。
- 信号/句柄：`rt_sigaction` 使用 wasm32 的 24 字节内核 `k_sigaction`；
  `rt_sigprocmask` 使用 8 字节内核 sigset。用户态 musl 的 128 字节 sigset
  由 libc 转换，不属于本 ABI。
- 所有路径参数都是 guest 内 NUL 结尾的 UTF-8 字节串；不是宿主路径。
- 所有 `*at` 调用支持 `AT_FDCWD`；`AT_SYMLINK_NOFOLLOW`/`AT_REMOVEDIR` 等
  按 Linux 语义，未支持标志返回 `-EINVAL`。

## 6. 数据结构与常量（wasm32 profile）

本节固定本文用到的结构体字节布局。字段宽度使用 Linux UAPI 的固定宽度类型；
禁止依赖宿主 C 的 `long`/指针宽度。所有多字节字段小端、自然对齐。

### 6.1 基本类型

| 类型 | 宽度 | 说明 |
|---|---:|---|
| `int` / `int32_t` | 4 | 有符号 |
| `unsigned int` / `uint32_t` | 4 | 无符号 |
| `long` | 4 | wasm32 的 C long |
| `size_t` | 4 | guest 地址空间大小 |
| `ssize_t` | 4 | 有符号字节数 |
| `off_t` / `loff_t` | 8 | 64-bit；按各调用约定拆字或写结果指针 |
| `time_t` | 8 | musl wasm32 的 time_t |
| 指针 | 4 | guest 线性内存偏移 |

### 6.2 `struct timespec` 与 time32 变体

```c
struct timespec {        /* 16 字节，time64 调用 403/412/414 使用 */
    int64_t tv_sec;      /* offset 0 */
    int64_t tv_nsec;     /* offset 8 */
};
struct timespec32 {      /* 8 字节，113/73/88 使用 */
    int32_t tv_sec;      /* offset 0 */
    int32_t tv_nsec;     /* offset 4 */
};
struct timeval {         /* 16 字节，169 使用 */
    int64_t tv_sec;      /* offset 0 */
    int64_t tv_usec;     /* offset 8 */
};
```

### 6.3 `struct pollfd` / `struct iovec`

```c
struct pollfd {          /* 8 字节 */
    int32_t fd;          /* 0 */
    int16_t events;      /* 4 */
    int16_t revents;     /* 6 */
};
struct iovec {           /* 8 字节 */
    uint32_t iov_base;   /* 0，guest 指针 */
    uint32_t iov_len;    /* 4 */
};
```

### 6.4 `struct kstat`（104 字节）

按 musl wasm32/asm-generic 的 `struct kstat`：`dev`、`ino`、`nlink`、`mode`、
`uid`、`gid`、`rdev`、`size`、`blksize`、`blocks`、`atime`、`mtime`、`ctime`
及各自的 `tv_nsec`，共 104 字节。布局由 Linux UAPI 头文件固定，不由本文件
重新定义；实现必须使用 UAPI 的字段偏移。

### 6.5 `struct utsname` / `struct sysinfo`

- `struct utsname`：390 字节，6 个 65 字节字段（`sysname`、`nodename`、
  `release`、`version`、`machine`、`domainname`）。
- `struct sysinfo`：312 字节，字段布局按 musl wasm32 的 `struct sysinfo`。

### 6.6 `termios`、`winsize` 与 ioctl

- `struct termios`：60 字节；`c_iflag@0`、`c_oflag@4`、`c_cflag@8`、
  `c_lflag@12`、`c_line@16`、`c_cc[32]@17`、`c_ispeed@52`、`c_ospeed@56`。
- `struct winsize`：8 字节；`ws_row@0`(u16)、`ws_col@2`(u16)、
  `ws_xpixel@4`、`ws_ypixel@6`。
- 支持的 ioctl：`TCGETS`、`TCSETS`、`TCSETSW`、`TCSETSF`、
  `TIOCGWINSZ`、`TIOCSWINSZ`；网络接口查询 `SIOCGIFCONF`、
  `SIOCGIFFLAGS`、`SIOCGIFADDR`、`SIOCGIFNETMASK`、`SIOCGIFMTU`、
  `SIOCGIFHWADDR`、`SIOCGIFINDEX` 等。未列出的请求返回 `-ENOTTY`。
- 只有 `lo`（127.0.0.1/8、MTU 65536）是真实接口；不存在 `eth0`。

### 6.7 `sockaddr` 常量

- `AF_UNIX=1`、`AF_INET=2`；`SOCK_STREAM=1`、`SOCK_DGRAM=2`、
  `SOCK_RAW=3`；`SOL_SOCKET=1`、`SO_ERROR=4` 等按 Linux 数值。
- `struct sockaddr_in` 16 字节：`sin_family@0`(u16)、`sin_port@2`(网络序
  u16)、`sin_addr@4`(网络序 u32)、`sin_zero@8[8]`。
- `socklen_t` 4 字节；地址长度按 Linux 语义检查。

### 6.8 信号结构

```c
struct k_sigaction {     /* 24 字节，rt_sigaction 的内核 ABI */
    uint32_t handler;     /* 0：0=SIG_DFL，1=SIG_IGN，>=2 为 wasm 表索引 */
    uint32_t flags;       /* 4 */
    uint64_t mask;        /* 8：内核 sigset，8 字节 */
};
```

`rt_sigprocmask` 的内核 sigset 也是 8 字节；用户态 `sigset_t` 的 128 字节
布局属于 musl，不属于本 ABI。信号处理函数通过 wasm 的
`__indirect_function_table` 调用；函数指针是表索引，不是线性内存地址。

### 6.9 `wasm_get_args` 结构（Linux wasm32 专有）

```c
struct wasm_process_args {   /* 20 字节头部 */
    int32_t len;              /* 0：总字节数（含头部和字符串） */
    int32_t envc;             /* 4 */
    int32_t argc;             /* 8 */
    uint32_t argv;            /* 12：guest 内 char* 数组偏移 */
    uint32_t envp;            /* 16：guest 内 char* 数组偏移 */
    char data[];              /* 20：字符串区 */
};
```

`wasm_get_args(buf, cap)` 成功返回总字节数；`cap` 不够或缓冲区越界返回
`-E2BIG`。`argv`/`envp` 指向 guest 内存中的 32-bit 指针数组，字符串以 NUL
结尾。

## 7. 启动与执行环境

- 模块导出 `_start` 和 `memory`；宿主调用 `_start`，不经过 ELF 加载器。
- 启动时：`brk` 初始值由运行时提供；`getcwd` 初始为 `/`；`argv[0]` 是
  程序名；环境变量通过 `wasm_get_args` 读取。
- 没有 vDSO、ELF auxv、动态链接器、`LD_PRELOAD`、`dlopen`。
- 单进程模型：`getpid()` 返回宿主分配的 guest pid；父子关系通过
  `execve`/`wait4` 的 wasm 进程树体现。没有内核线程，没有 pthread 克隆。
- 文件系统是宿主导出的 VFS 根；`/proc`、`/sys` 只提供实际实现的节点，
  不伪造完整内核视图。
- 网络：AF_INET 客户端通过宿主 bridge/relay 走真实字节；没有 relay 时
  连接失败返回真实错误；DNS 由 guest libc 配置决定，不做隐式宿主解析。

## 8. 一致性要求

一个实现要声称支持 c6os-linux-abi v0，必须满足：

1. 本文第 4 节列出的调用都按 Linux 的号、参数顺序和返回约定工作；
   未列出的调用返回 `-ENOSYS`。
2. 第 6 节的结构体/常量与 Linux wasm32 UAPI 一致；不得用宿主 C 的
   `long`/指针宽度重新布局。
3. 错误路径返回 Linux errno 的负值；不得返回假成功或非 Linux 错误。
4. 同一份 Linux 源码（只使用本子集）用 musl wasm32 重编译后无需改代码
   即可运行；这是源码兼容，不是二进制兼容。
5. 不把 c6os 私有扩展混入 Linux 调用号；扩展必须是独立入口/独立命名空间。

## 9. 与“完整 Linux/POSIX/libc”的区别

- c6os-linux-abi v0 **不是**完整 Linux ABI；它是可验证、可扩展的子集。
- POSIX 是 API 标准，不是内核 ABI；c6os 只承诺子集调用，不承诺整个
  POSIX 函数集合。
- libc 兼容取决于 libc 是否有 wasm32 端口并用本子集实现；当前参考是
  **musl wasm32**。glibc 的 ABI（ELF、动态链接、TLS、NSS）不在本 ABI 内。
- 因此正确的说法是：**Linux 应用源码（只使用本子集）可以不改代码重编译
  到 c6os；不能说是 Linux/glibc 二进制或完整 POSIX 兼容。**

## 10. 全项目 ABI 统一策略

c6os-linux-abi 是**唯一的 guest 可见系统调用 ABI**。统一分三类处理，不把
“宿主内部接口”硬说成 Linux 系统调用：

| 表面 | 统一后的角色 |
|---|---|
| wasm32 guest 系统调用 | 只用 `linux.syscall` + c6os-linux-abi 的 asm-generic 号表 |
| native x86_64/aarch64 c6os 源码 | 使用同一套 c6os-linux-abi 语义/结构；入口层把规范号翻译成该架构的系统调用号 |
| `env.uya_wasm_syscall` / `env.uya_win_*` | 旧 uya-agent 专用表面，**弃用**；只能作为过渡适配器，不再是独立 ABI |
| `env.c6_wasm_*`（c6os.wasm 的宿主 import） | c6os 内核与宿主之间的**宿主服务接口**，不是 Linux 系统调用 ABI；内部保留，但不得暴露给 guest |
| `linux.fork` | c6os 扩展入口，独立命名；不占用 Linux 调用号，也不冒充 `clone` |

统一规则：

1. **单一号表**：`include/c6os-linux-abi/c6os_linux_abi.h` 是唯一来源；
   `LX_SYS_*`、`WASM_LX_SYS_*`、`__NR_*` 只能引用它或由它生成，不得各写一套。
2. **单一结构布局**：guest 结构以 Linux wasm32 UAPI 为准；native 入口按同一
   字段顺序/宽度翻译，不得用宿主 `long` 重新布局。
3. **单一错误约定**：所有入口返回 `>=0` 或 `-errno`；不支持的调用 `-ENOSYS`。
4. **私有扩展隔离**：c6os 扩展使用独立入口/独立编号空间，不能混入 Linux
   调用号；旧扩展保留时必须标注“非 c6os-linux-abi”。
5. **构建门禁**：所有 guest 产物必须通过
   `tools/c6os-linux-abi/check-tables.mjs`（号表/导入检查）和
   `check-probe.mjs`；新增 wasm guest 只允许导入
   `linux.syscall`/`linux.get_thread_area`（确需 fork 的再加独立 `linux.fork`）。
6. **native 兼容边界**：native x86_64 的“外部 Linux x86_64 二进制兼容”不是
   c6os-linux-abi 的承诺；c6os 自己的 native 程序按统一号表/翻译层编译。
   若保留旧 x86_64 Linux 号入口，它只是兼容后端，不是第二套 ABI。

迁移顺序（只列顺序，不是承诺实现细节）：先让 wasm guest 全部走
`linux.syscall`（uya-agent 的 Linux 目标、BusyBox、Alpine 用户态），再把
native 入口的号表切换到同一来源，最后删除旧 `uya_wasm_syscall`/`uya_win_*`
guest 路径。
