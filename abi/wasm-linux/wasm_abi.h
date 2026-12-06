#ifndef C6OS_WASM_ABI_H
#define C6OS_WASM_ABI_H

/* wasm32 版 Linux ABI 常量与结构布局（P2 最小集 + P3 hi 路径）。
 *
 * syscall 号与 include/c6os/linux_abi.h 的 LX_SYS_* 逐项一致（x86-64 Linux 号），
 * 但参数不再来自 LxRegs：wasm 下 nr/a0..a5 由 lx_syscall_wasm() 显式传入，
 * 指针参数直接从线性内存取，返回值沿用 Linux 的 -errno 约定。
 *
 * 布局常量必须是 32 位值：include/c6os/config.h 里的
 * C6OS_LINUX_STACK_TOP=0x7fffffffe000ull 等 64 位 VA 在 wasm32 上不可用。
 */

#include "c6os/types.h"

/* ---- 系统调用号（等同 linux_abi.h 的 LX_SYS_*）------------------------ */
#ifndef LX_SYS_read
#define LX_SYS_read             0
#define LX_SYS_write            1
#define LX_SYS_close            3
#define LX_SYS_stat             4
#define LX_SYS_fstat            5
#define LX_SYS_poll             7
#define LX_SYS_lseek            8
#define LX_SYS_brk             12
#define LX_SYS_rt_sigaction    13
#define LX_SYS_rt_sigprocmask 14
#define LX_SYS_ioctl           16
#define LX_SYS_pipe            22
#define LX_SYS_access          21
#define LX_SYS_dup             32
#define LX_SYS_dup2            33
#define LX_SYS_nanosleep       35
#define LX_SYS_getpid          39
#define LX_SYS_socket          41
#define LX_SYS_connect         42
#define LX_SYS_send            44
#define LX_SYS_recv            45
#define LX_SYS_sendto          46
#define LX_SYS_recvfrom        47
#define LX_SYS_getsockopt      55
#define LX_SYS_exit            60
#define LX_SYS_fcntl           72
#define LX_SYS_getcwd          79
#define LX_SYS_mkdir           83
#define LX_SYS_gettimeofday    96
#define LX_SYS_setrlimit      160
#define LX_SYS_getdents64     217
#define LX_SYS_set_tid_address 218
#define LX_SYS_openat         257
#define LX_SYS_clock_gettime  228
#define LX_SYS_gettid         186
#define LX_SYS_newfstatat     262
#define LX_SYS_set_robust_list 273
#define LX_SYS_dup3           292
#define LX_SYS_pipe2          293
#define LX_SYS_prlimit64      302
#define LX_SYS_rseq           334
#define LX_SYS_faccessat2     439
#define LX_SYS_rt_sigreturn    15
#define LX_SYS_kill            62
#define LX_SYS_sigaltstack    131
#define LX_SYS_tkill          200
#define LX_SYS_tgkill         234
#endif
#define WASM_LX_SYS_read          LX_SYS_read
#define WASM_LX_SYS_write         LX_SYS_write
#define WASM_LX_SYS_close         LX_SYS_close
#define WASM_LX_SYS_stat          LX_SYS_stat
#define WASM_LX_SYS_fstat         LX_SYS_fstat
#define WASM_LX_SYS_poll          LX_SYS_poll
#define WASM_LX_SYS_lseek         LX_SYS_lseek
#define WASM_LX_SYS_brk           LX_SYS_brk
#define WASM_LX_SYS_rt_sigaction  LX_SYS_rt_sigaction
#define WASM_LX_SYS_rt_sigprocmask LX_SYS_rt_sigprocmask
#define WASM_LX_SYS_ioctl         LX_SYS_ioctl
#define WASM_LX_SYS_pipe          LX_SYS_pipe
#define WASM_LX_SYS_pipe2         LX_SYS_pipe2
#define WASM_LX_SYS_access        LX_SYS_access
#define WASM_LX_SYS_dup           LX_SYS_dup
#define WASM_LX_SYS_dup2          LX_SYS_dup2
#define WASM_LX_SYS_dup3          LX_SYS_dup3
#define WASM_LX_SYS_nanosleep     LX_SYS_nanosleep
#define WASM_LX_SYS_getpid        LX_SYS_getpid
#define WASM_LX_SYS_socket        LX_SYS_socket
#define WASM_LX_SYS_connect       LX_SYS_connect
#define WASM_LX_SYS_send          LX_SYS_send
#define WASM_LX_SYS_recv          LX_SYS_recv
#define WASM_LX_SYS_sendto        LX_SYS_sendto
#define WASM_LX_SYS_recvfrom      LX_SYS_recvfrom
#define WASM_LX_SYS_getsockopt    LX_SYS_getsockopt
#define WASM_LX_SYS_exit          LX_SYS_exit
#define WASM_LX_SYS_fcntl         LX_SYS_fcntl
#define WASM_LX_SYS_getcwd        LX_SYS_getcwd
#define WASM_LX_SYS_mkdir         LX_SYS_mkdir
#define WASM_LX_SYS_gettimeofday  LX_SYS_gettimeofday
#define WASM_LX_SYS_setrlimit     LX_SYS_setrlimit
#define WASM_LX_SYS_getdents64    LX_SYS_getdents64
#define WASM_LX_SYS_set_tid_address LX_SYS_set_tid_address
#define WASM_LX_SYS_openat        LX_SYS_openat
#define WASM_LX_SYS_clock_gettime LX_SYS_clock_gettime
#define WASM_LX_SYS_gettid        LX_SYS_gettid
#define WASM_LX_SYS_newfstatat    LX_SYS_newfstatat
#define WASM_LX_SYS_set_robust_list LX_SYS_set_robust_list
#define WASM_LX_SYS_prlimit64     LX_SYS_prlimit64
#define WASM_LX_SYS_rseq          LX_SYS_rseq
#define WASM_LX_SYS_faccessat2    LX_SYS_faccessat2

/* ---- 规范 i64 入口（c6os-linux-abi v0 / M2）---------------------------
 * 实现在 abi/wasm-linux/wasm_linux_abi.c6；宿主把 guest 的
 * `linux.syscall(nr:i64, a1..a6:i64) -> i64` 导入绑到这里。
 * 号是 x86_64 Linux 号、返回 -errno、指针是内核线性内存偏移；未收录号
 * -ENOSYS、nr 高 32 位非 0 -EINVAL。linux_exit_code() 返回最近一次
 * exit/exit_group 记下的低 8 位退出码（本入口不进入 wasm_task_exit）。
 * 这里只加声明：legacy 号表/结构与 lx_syscall_wasm 的语义都不动。 */
i64 linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5);
i64 linux_exit_code(void);
/* 规范入口信号表的只读诊断导出：返回当前 pending 位图（bit sig-1）。
 * 没有异步投递引擎，kill 只能把信号记成 pending；测试/宿主用它验证这一
 * 真实状态，而不是假装处理器已经被调用。 */
i64 linux_sig_pending(void);

/* ---- errno（负值返回；号码同 Linux x86-64）---------------------------- */
#ifndef LX_EBADF
#define LX_EBADF   9
#define LX_EFAULT  14
#define LX_ENOMEM  12
#define LX_EINVAL  22
#define LX_ENOSYS  38
#define LX_EAGAIN  11
#define LX_EPIPE   32
#define LX_ENOENT  2
#define LX_EACCES  13
#define LX_EINPROGRESS 115
#define LX_ENOTCONN 107
#define LX_ENOTTY  25
#define LX_EINTR    4
#define LX_ENOPROTOOPT 92
#define LX_EOPNOTSUPP  95
#define LX_EPERM    1
#define LX_ESRCH    3
#define LX_EEXIST  17
#define LX_ENOTDIR 20
#define LX_EISDIR  21
#define LX_ENOSPC  28
#define LX_EROFS   30
#define LX_ENAMETOOLONG 36
#define LX_ENOTEMPTY 39
#define LX_ELOOP   40
#define LX_ESPIPE  29
#endif
#define WASM_EBADF      LX_EBADF
#define WASM_EFAULT     LX_EFAULT
#define WASM_ENOMEM     LX_ENOMEM
#define WASM_EINVAL     LX_EINVAL
#define WASM_ENOSYS     LX_ENOSYS
#define WASM_EAGAIN     LX_EAGAIN
#define WASM_EPIPE      LX_EPIPE
#define WASM_ENOENT     LX_ENOENT
#define WASM_EACCES     LX_EACCES
#define WASM_EINPROGRESS LX_EINPROGRESS
#define WASM_ENOTCONN   LX_ENOTCONN
#define WASM_ENOTTY     LX_ENOTTY
#define WASM_EINTR      LX_EINTR
#define WASM_ENOPROTOOPT LX_ENOPROTOOPT
#define WASM_EOPNOTSUPP  LX_EOPNOTSUPP
#define WASM_EPERM      LX_EPERM
#define WASM_ESRCH      LX_ESRCH
#define WASM_EEXIST     LX_EEXIST
#define WASM_ENOTDIR    LX_ENOTDIR
#define WASM_EISDIR     LX_EISDIR
#define WASM_ENOSPC     LX_ENOSPC
#define WASM_EROFS      LX_EROFS
#define WASM_ENAMETOOLONG LX_ENAMETOOLONG
#define WASM_ENOTEMPTY  LX_ENOTEMPTY
#define WASM_ELOOP      LX_ELOOP
#define WASM_ESPIPE     LX_ESPIPE

/* ---- 信号（规范入口 rt_sigaction(13)/rt_sigprocmask(14)/kill(62)）------ */
/* SIG_DFL/SIG_IGN 是 handler 的两个特殊值；SA_RESTORER/SA_RESTART 必须
 * 原样保存（guest 的 glibc 用 SA_RESTORER 判断 restorer 槽有效）。 */
#define WASM_SIG_DFL        0ull
#define WASM_SIG_IGN        1ull
#define WASM_SIGKILL        9
#define WASM_SIGSTOP        19
#define WASM_SA_RESTORER    0x04000000ull
#define WASM_SA_RESTART     0x10000000ull
#define WASM_SIG_BLOCK      0
#define WASM_SIG_UNBLOCK    1
#define WASM_SIG_SETMASK    2
#define WASM_SIGSET_SIZE    8u
#define WASM_SIGACTION_SIZE 32u
#define WASM_NSIG           65u

/* ---- 常用 Linux 标志位 ------------------------------------------------ */
#define WASM_AF_INET      2
#define WASM_AF_INET6     10
#define WASM_SOCK_STREAM  1
#define WASM_SOCK_DGRAM   2
#define WASM_SOL_SOCKET   1
#define WASM_SO_ERROR     4
#define WASM_SO_KEEPALIVE 9
#define WASM_SO_RCVTIMEO  20
#define WASM_SO_SNDTIMEO  21
#define WASM_IPPROTO_TCP  6
#define WASM_TCP_NODELAY  1
#define WASM_AT_FDCWD     (-100)
#define WASM_AT_SYMLINK_NOFOLLOW 0x100
#define WASM_AT_EACCESS   0x200
/* unlinkat(263): the same bit as AT_EACCESS, but only for that call. */
#define WASM_AT_REMOVEDIR 0x200
#define WASM_AT_NO_AUTOMOUNT 0x800
#define WASM_AT_EMPTY_PATH 0x1000
/* statx(332): AT_STATX_SYNC_TYPE mask (SYNC_AS_STAT / FORCE_SYNC / DONT_SYNC). */
#define WASM_AT_STATX_SYNC_TYPE 0x6000
#define WASM_R_OK         4u
#define WASM_W_OK         2u
#define WASM_X_OK         1u
#define WASM_F_OK         0u
#define WASM_O_RDONLY     0
#define WASM_O_WRONLY     1
#define WASM_O_RDWR       2
#define WASM_O_ACCMODE    3u
#define WASM_O_CREAT     0x40
#define WASM_O_TRUNC     0x200
#define WASM_O_APPEND    0x400
#define WASM_O_NONBLOCK  0x800
#define WASM_O_CLOEXEC   0x80000
#define WASM_F_GETFL     3
#define WASM_F_SETFL     4
#define WASM_SEEK_SET     0
#define WASM_SEEK_CUR     1
#define WASM_SEEK_END     2
#define WASM_POLLIN       0x0001u
#define WASM_POLLPRI      0x0002u
#define WASM_POLLOUT      0x0004u
#define WASM_POLLERR      0x0008u
#define WASM_POLLHUP      0x0010u
#define WASM_POLLNVAL     0x0020u

/* ---- guest 指针校验（唯一入口；实现在 wasm_syscall.c6）-----------------
 * 所有 syscall 的指针参数都必须经过这里，绝不裸解引用，也绝不 (u32) 截断
 * i64 参数（高 32 位非 0 / 负数是 -EFAULT，不是"折成低地址"）。
 *
 *   wasm_guest_ptr(i64 value, u32 len)   1 = 可以安全读写 [value, value+len)
 *   wasm_guest_range(u32 ptr, u32 len)   同上，但参数已经是确认过的 32 位偏移
 *   wasm_guest_cstr(i64 value, u32 max)  >=0 = 字符串长度（不含 NUL），-1 = EFAULT
 *
 * 规则（全部返回 0/-1 => 调用方返回 -EFAULT；永不 trap、永不越窗、永不在
 * 地址 0 写入）：
 *   1. len == 0 时不解引用任何字节，任何指针（含 NULL）都通过 —— 与 Linux
 *      的 read(fd, NULL, 0) == 0 一致；
 *   2. len > 0 时 NULL（0）与任何 [0, WASM_GUEST_BASE) 的地址都拒绝：那是
 *      内核的 data/BSS，不是 guest 缓冲区；
 *   3. [value, value+len) 必须完整落在 [WASM_GUEST_BASE, WASM_MEM_LIMIT) 内；
 *      算术不 wrap（先比 ptr 再比 len <= LIMIT - ptr，u32 减法）；
 *   4. 高 32 位非 0（含负数）拒绝 —— 不做 32 位截断。
 *
 * 允许 NULL 的调用（在调用点显式判 NULL，不进 helper）：rt_sigaction 的
 * act（NULL = 只查询，Linux 语义）和 oldact、rt_sigprocmask 的 set/old
 * （两个都 NULL = 纯 no-op）、gettimeofday 的 tz、nanosleep 的 rem、
 * prlimit64/setrlimit 的 new/old、set_tid_address 的 tidptr、
 * set_robust_list 的 head、sendto 的 addr（addrlen==0 时）、recvfrom 的
 * addr/addrlenp、madvise(len==0)、
 * getrandom(len==0)、getdents64(count==0)。其余调用（pipe2 的 fds、getcwd
 * 的 buf、openat 的 path、stat 的 buf …）NULL 一律 -EFAULT。
 */
i32 wasm_guest_ptr(i64 value, u32 len);
i32 wasm_guest_range(u32 ptr, u32 len);
i32 wasm_guest_cstr(i64 value, u32 max);

/* 内核内部（非 guest）调用入口：指针是内核自己编译进来的地址，不做窗口
 * 限制，只做 [0, WASM_MEM_LIMIT) 的 wrap 校验。唯一用户是
 * tests/wasm/wasm_core_main.c6 的内核自测；宿主只能看到 linux_syscall /
 * lx_syscall_wasm 两个**已校验**入口。 */
i64 wasm_kernel_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5);

/* ---- tty / ioctl（P6：TUI 页需要的终端语义）-------------------------- */
/* Linux x86-64 的请求号，与 include/c6os/linux_abi.h、agent 的 term/tty.uya
 * 和我们自己的 web 页保持一致（三处抄错都会表现为「静默什么都不做」）。 */
#define WASM_TCGETS       0x5401u
#define WASM_TCSETS       0x5402u
#define WASM_TIOCGWINSZ   0x5413u
#define WASM_TIOCSWINSZ   0x5414u

/* Linux x86-64 termios：4×u32 + c_line + c_cc[32] + 3 pad + 2×u32 = 60 字节。
 * wasm 侧只关心 c_iflag/c_lflag 的低 32 位与 c_cc 的两个下标，所以整份 layout
 * 只要字节数对得上就够了。 */
#define WASM_TERMIOS_SIZE  60u

/* struct winsize：4×u16 = 8 字节（ws_row, ws_col, ws_x, ws_y）。 */
typedef struct WasmWinSize {
    u16 ws_row;
    u16 ws_col;
    u16 ws_x;
    u16 ws_y;
} WasmWinSize;

/* 默认 80×24 = **兜底**，不是答案。真实几何来自宿主的三个导入
 * （c6_wasm_winsize_rows/cols/seq，声明在 wasm_syscall.c6）：页面把 xterm 的
 * 网格放进 SAB 的 COLS/ROWS，内核在每次 guest syscall 入口读一次，并在
 * RESIZE_SEQ 变化时补 SIGWINCH。宿主答 0（node harness、没有 SAB 的页面、
 * 独立内核测试）才用这里的值 —— 所以 TIOCGWINSZ 永远不是 0×0，也永远
 * 不会因为宿主缺终端而 trap。 */
#define WASM_WINSIZE_DEF_ROWS 24u
#define WASM_WINSIZE_DEF_COLS 80u

/* SIGWINCH（linux/signal.h 的 x86-64 号）。tty 尺寸变化唯一的通知信号。 */
#define WASM_SIG_WINCH 28u

#define WASM_LFLAG_ISIG   0x0001u
#define WASM_LFLAG_ICANON 0x0002u
#define WASM_LFLAG_ECHO   0x0008u
#define WASM_LFLAG_IEXTEN 0x8000u
#define WASM_IFLAG_ICRNL  0x0100u
#define WASM_IFLAG_IXON   0x0400u
#define WASM_CC_VTIME     5u
#define WASM_CC_VMIN      6u

/* ---- 结构布局（宿主 harness 按同一布局读写线性内存）------------------ */
/* wasm32 的 i64 仍是 64 位；timespec/timeval 用两个 i64，共 16 字节。 */
typedef struct WasmTimespec {
    i64 tv_sec;
    i64 tv_nsec;
} WasmTimespec;

typedef struct WasmTimeval {
    i64 tv_sec;
    i64 tv_usec;
} WasmTimeval;

/* Linux x86-64 `struct rlimit`：两个 unsigned long（rlim_t）各 8 字节，
 * 共 16 字节。prlimit64(302)/setrlimit(160) 共用同一张表。 */
typedef struct WasmLimit {
    u64 rlim_cur;
    u64 rlim_max;
} WasmLimit;

#define WASM_RLIMIT_CPU        0u
#define WASM_RLIMIT_FSIZE      1u
#define WASM_RLIMIT_DATA       2u
#define WASM_RLIMIT_STACK      3u
#define WASM_RLIMIT_CORE       4u
#define WASM_RLIMIT_RSS        5u
#define WASM_RLIMIT_NPROC      6u
#define WASM_RLIMIT_NOFILE     7u
#define WASM_RLIMIT_MEMLOCK    8u
#define WASM_RLIMIT_AS         9u
#define WASM_RLIMIT_LOCKS     10u
#define WASM_RLIMIT_SIGPENDING 11u
#define WASM_RLIMIT_MSGQUEUE  12u
#define WASM_RLIMIT_NICE      13u
#define WASM_RLIMIT_RTPRIO    14u
#define WASM_RLIMIT_RTTIME    15u
#define WASM_RLIMIT_NLIMITS   16u
#define WASM_RLIM_INFINITY    (~0ull)

/* set_tid_address(218) 的 tidptr、set_robust_list(273) 的 head/len 与
 * rseq(334) 的 struct rseq 大小（x86_64 UAPI）。 */
#define WASM_ROBUST_LIST_SIZE 24u
#define WASM_RSEQ_SIZE        32u
/* Linux 的 sys_rseq 不校验 sig（只把它留给用户态 abort handler），但真实
 * glibc 启动固定传 RSEQ_SIG；除此之外的"任意签名"不接受。 */
#define WASM_RSEQ_SIG         0x53053053u

/* struct sockaddr_in: 16 字节，addr 用网络字节序的 u32。 */
typedef struct WasmSockAddr {
    u16 sin_family;
    u16 sin_port;
    u32 sin_addr;
    u8  sin_zero[8];
} WasmSockAddr;

/* struct pollfd: fd(i32) + events(i16) + revents(i16) = 8 字节。 */
typedef struct WasmPollFd {
    i32 fd;
    u16 events;
    u16 revents;
} WasmPollFd;

/* Linux x86-64 struct stat（144 字节）。P5 如改用 wasm32 musl 布局，
 * 需要同步调整宿主 fs_fstat 填充侧；字段宽度在这里显式固定。 */
typedef struct WasmStat {
    i64 st_dev;
    i64 st_ino;
    i64 st_nlink;
    u32 st_mode;
    u32 st_uid;
    u32 st_gid;
    u32 __pad0;
    i64 st_rdev;
    i64 st_size;
    i64 st_blksize;
    i64 st_blocks;
    WasmTimespec st_atim;
    WasmTimespec st_mtim;
    WasmTimespec st_ctim;
    i64 __unused[3];
} WasmStat;

#define WASM_CLOCK_REALTIME  0
#define WASM_CLOCK_MONOTONIC 1

/* ---- 32 位线性内存布局 ------------------------------------------------
 * 与 wasm-ld 的 --initial-memory=2097152 一致。实测（build/wasm-load/
 * c6os.wasm，见 tools/wasm-linux-abi/check-kernel-pointers.mjs）：
 *
 *   [0x0, 0x400)        零页（没有任何东西；旧 range_ok 允许往地址 0 写）
 *   [0x400, ~0x500)     data/BSS（fd/对象表等静态状态）
 *   [0x112d0, 0x212d0)  lld 预留的 64 KiB 栈（栈顶 __stack_pointer=0x212d0）
 *   [0x180000, 0x200000) guest 指针窗口 = 宿主跨内存拷贝暂存区
 *   [0x200000, ...)     bump arena（进程槽位表；memory.grow 从这里向上）
 *
 * 关键点：窗口起点 0x180000 在栈顶 0x212d0 **之上**，两者不重叠；窗口里
 * 在启动时全是 0（check-kernel-pointers.mjs 断言这一点），所以 guest 指针
 * 既读不到内核 data/BSS/栈，也写不坏它们。
 *
 * 下面的 WASM_STACK_TOP / WASM_BRK_* 只是给上层（guest 侧链接脚本提示）
 * 用的 32 位常量，**不参与**窗口校验；brk 的地址由宿主翻译成暂存区。
 *
 * 注意：WASM_MEM_LIMIT 同时是窗口上界和 arena 起点，不是"线性内存上界"
 * （memory.grow 会让实际内存超过它）。
 */

/* ---- guest 指针窗口（P0：内核永不信任 guest 指针）----------------------
 * wasm 只有一条线性内存：内核的 data/BSS/栈和宿主拷进来的 guest 缓冲区住在
 * 同一个地址空间。所以 syscall 的指针参数**不能**接受任意 [0, 2 MiB)：
 * 那样 guest 传 0（NULL）或 0x1000（内核 BSS）都会被当成合法缓冲区，内核
 * 会真的在地址 0 或自己的表上读写——静默损坏，比 trap 更糟。
 *
 * 唯一合法的窗口就是宿主桥的跨内存拷贝暂存区：
 *
 *   [WASM_GUEST_BASE, WASM_MEM_LIMIT) = [0x180000, 0x200000)
 *
 * 这是宿主的 A/B/C/S_DATA 暂存块（见 web/x64-alpine/web/adapter.mjs、
 * web/host-worker.js、tools/wasm-host/imports.mjs、tools/wasm-run/
 * run-wasm-load.js 与各 check-*.mjs）；所有宿主都把 guest 缓冲区拷到这里再
 * 调 syscall，所以真实链路里窗口外的指针一个都不会出现。
 *
 * 校验只有一处：wasm_guest_ptr() / wasm_guest_range() / wasm_guest_cstr()
 * （实现在 wasm_syscall.c6，语义见那里的注释）。内核自己编译进来的调用
 * （tests/wasm/wasm_core_main.c6）走 wasm_kernel_syscall()，不做窗口限制：
 * 那是内核代码，不是 guest 输入。
 */
#define WASM_GUEST_BASE 0x180000u   /* 宿主跨内存拷贝暂存区起点 */
#define WASM_GUEST_SIZE 0x080000u   /* 512 KiB 窗口 */
#define WASM_MEM_LIMIT  0x200000u   /* 2 MiB：初始线性内存 = 窗口上界 */
#define WASM_BRK_BASE   0x100000u
#define WASM_BRK_LIMIT  0x140000u
#define WASM_STACK_TOP  0x1F0000u
#define WASM_FD_MAX     256u
/* 描述符背后的"对象"表（dup/dup2 复制描述符、对象单独计引用；见
 * wasm_syscall.c6 的 fd 表注释）。 */
#define WASM_OBJ_MAX    128u

/* ---- 动态进程槽位表（原来的 WASM_PROC_MAX=32 已删除）------------------
 * 每进程一行 fd 表（WASM_FD_MAX 项）+ 一行信号状态（处置/屏蔽/挂起）+
 * 一条 pid->slot 映射，原先是 4 张按 WASM_PROC_MAX 定长的静态表，于是
 * "第 33 个进程"（即使前 32 个早已退出）必然失败。现在：
 *
 *   - 表本身是 growable 的：首次用到 slot N 时按 2 倍扩到 > N（行是定长，
 *     扩表 = 分配新表 + 8 字节粒度搬旧行，旧表留在 arena 里，因为 c6 没有
 *     free；总开销 ≤ 2×最终表大小，见 wasm_syscall.c6 的 wasm_arena_alloc）；
 *   - 表从 WASM_ARENA_BASE（= 初始 2 MiB 之后的第一个字节，原来就是栈顶，
 *     从来不属于 data/BSS）向上 bump 分配，用 wasm 的 memory.grow 按页扩展
 *     （指令由 abi/wasm-linux/wasm_mem.ll 手写提供，c6 没有对应 builtin）；
 *   - 因此**并发进程数只受线性内存限制**，不再有 32 的硬上限；宿主回收
 *     槽位后槽位号也不会无限增长（见 web/x64-alpine/web/adapter.mjs 的
 *     freeKernelSlots）。
 *
 * WASM_PROC_SLOT_MAX 只是槽位号的算术上限（保证 cap × sizeof 行 不溢出
 * u32，同时也是 wasm32 地址空间不可能超出的量级），不是并发进程上限。
 */
#define WASM_PROC_SLOT_MAX  262144u  /* 2^18 个槽位号；与 arena 大小无关 */
#define WASM_PROC_SLOT_INIT 8u       /* 首次扩表的最小容量 */
#define WASM_ARENA_BASE     0x200000u /* 初始线性内存末尾，bump 起点 */
#define WASM_ARENA_PAGE     65536u    /* wasm 页 */
#define WASM_ARENA_MIN_PAGES 8u       /* 每次至少扩 512 KiB，避免逐槽 grow */

/* 内存管道表：每条管道一个环形缓冲区。16 条 × 4 KiB 足够 shell 管道，
 * 同时把 wasm BSS 控制在 64 KiB；表满时 pipe2 返回 -EMFILE。 */
#define WASM_PIPE_MAX   16u
#define WASM_PIPE_SIZE  4096u
#define WASM_EMFILE     24

#endif /* C6OS_WASM_ABI_H */
