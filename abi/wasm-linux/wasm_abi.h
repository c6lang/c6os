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

/* 默认 80×24：没有 SAB 窗口尺寸的宿主（node harness、独立内核测试）也能让
 * TIOCGWINSZ 有确定值，屏幕不会是 0×0。 */
#define WASM_WINSIZE_DEF_ROWS 24u
#define WASM_WINSIZE_DEF_COLS 80u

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
 * 与 wasm-ld 的 --initial-memory 一致；栈由 lld 自己放在高位，
 * 这里的 WASM_STACK_TOP 只是给上层使用的 wasm 专用 32 位常量。
 * brk 从 1 MiB 起向上 bump；0x150000+ 留给 JS 宿主做跨内存拷贝暂存区。
 */
#define WASM_MEM_LIMIT  0x200000u   /* 2 MiB 初始线性内存 */
#define WASM_BRK_BASE   0x100000u
#define WASM_BRK_LIMIT  0x140000u
#define WASM_STACK_TOP  0x1F0000u
#define WASM_FD_MAX     256u
/* 描述符背后的"对象"表（dup/dup2 复制描述符、对象单独计引用；见
 * wasm_syscall.c6 的 fd 表注释）。 */
#define WASM_OBJ_MAX    128u
#define WASM_PROC_MAX   32u
/* 内存管道表：每条管道一个环形缓冲区。16 条 × 4 KiB 足够 shell 管道，
 * 同时把 wasm BSS 控制在 64 KiB；表满时 pipe2 返回 -EMFILE。 */
#define WASM_PIPE_MAX   16u
#define WASM_PIPE_SIZE  4096u
#define WASM_EMFILE     24

#endif /* C6OS_WASM_ABI_H */
