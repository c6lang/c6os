#ifndef C6OS_LX_LINUX_ABI_H
#define C6OS_LX_LINUX_ABI_H

#include "c6os/types.h"
#include "c6os/config.h"
#include "c6os/port.h"
/* 号表唯一来源：x86_64 Linux 号 + x64 syscall 缓冲布局。
 * 本文件不写任何系统调用号数字，下面的 LX_SYS_* 全部是 C6OS_NR_* 的别名；
 * tools/c6os-linux-abi/check-tables.mjs 保证别名与权威头不漂移。 */
#include "c6os-linux-abi/c6os_linux_abi.h"

/* Linux ELF 二进制兼容层（personality）的内部契约。
 *
 * 注意：本层用 C 而不是 c6 编写，这是**刻意的**——它必须逐字节复现 Linux 的
 * C ABI 产物（ELF64 结构、auxv、stat/sigaction 布局）。用 c6 的 LP64 模型去
 * 描述 ILP32/LP64 混合的 ABI 表，正是 architecture.md §3 警告的那类风险。
 * 规则：linux/ 下的文件只有在 C6OS_LINUX_ABI=1 时才进入编译单元列表。 */

/* execve 的参数区上限（Linux 的 ARG_MAX 语义：指针个数与总字节两个维度）。
 * 这两个值同时被 linux/proc.c（读用户 argv/envp）和 linux/elf64.c（压栈）用，
 * 放在这里避免两处各写一份而漂移。 */
#define LX_ARG_MAX    4096u
#define LX_ARG_BYTES  131072ull       /* 单个参数字符串上限 128KB（同 Linux） */

/* ---------------------------------------------------------------------- */
/* 系统调用号：LX_SYS_* == C6OS_NR_*（x86_64 Linux 号）                    */
/* ---------------------------------------------------------------------- */
/* 历史名字保留给 linux 目录的 .c 与 port/x86_64/linux.c：改号只改
 * include/c6os-linux-abi/c6os_linux_abi.h，这里永远只是别名。
 * send/recv 在 x86_64 表里不存在（64/65 是 semget/semop），所以这里也没有
 * LX_SYS_send/LX_SYS_recv；旧 uya-agent 的 44/45 号在
 * abi/wasm-linux/wasm_abi.h 的 legacy ABI 里，与 Linux 号表无关。 */
#define LX_SYS_accept                   C6OS_NR_accept
#define LX_SYS_accept4                  C6OS_NR_accept4
#define LX_SYS_access                   C6OS_NR_access
#define LX_SYS_alarm                    C6OS_NR_alarm
#define LX_SYS_arch_prctl               C6OS_NR_arch_prctl
#define LX_SYS_bind                     C6OS_NR_bind
#define LX_SYS_brk                      C6OS_NR_brk
#define LX_SYS_capget                   C6OS_NR_capget
#define LX_SYS_capset                   C6OS_NR_capset
#define LX_SYS_chdir                    C6OS_NR_chdir
#define LX_SYS_chmod                    C6OS_NR_chmod
#define LX_SYS_chown                    C6OS_NR_chown
#define LX_SYS_clock_getres             C6OS_NR_clock_getres
#define LX_SYS_clock_gettime            C6OS_NR_clock_gettime
#define LX_SYS_clock_nanosleep          C6OS_NR_clock_nanosleep
#define LX_SYS_clock_settime            C6OS_NR_clock_settime
#define LX_SYS_clone                    C6OS_NR_clone
#define LX_SYS_clone3                   C6OS_NR_clone3
#define LX_SYS_close                    C6OS_NR_close
#define LX_SYS_connect                  C6OS_NR_connect
#define LX_SYS_copy_file_range          C6OS_NR_copy_file_range
#define LX_SYS_dup                      C6OS_NR_dup
#define LX_SYS_dup2                     C6OS_NR_dup2
#define LX_SYS_dup3                     C6OS_NR_dup3
#define LX_SYS_epoll_create1            C6OS_NR_epoll_create1
#define LX_SYS_epoll_ctl                C6OS_NR_epoll_ctl
#define LX_SYS_epoll_pwait              C6OS_NR_epoll_pwait
#define LX_SYS_epoll_wait               C6OS_NR_epoll_wait
#define LX_SYS_eventfd2                 C6OS_NR_eventfd2
#define LX_SYS_execve                   C6OS_NR_execve
#define LX_SYS_exit                     C6OS_NR_exit
#define LX_SYS_exit_group               C6OS_NR_exit_group
#define LX_SYS_faccessat                C6OS_NR_faccessat
#define LX_SYS_faccessat2               C6OS_NR_faccessat2
#define LX_SYS_fallocate                C6OS_NR_fallocate
#define LX_SYS_fchdir                   C6OS_NR_fchdir
#define LX_SYS_fchmod                   C6OS_NR_fchmod
#define LX_SYS_fchmodat                 C6OS_NR_fchmodat
#define LX_SYS_fchown                   C6OS_NR_fchown
#define LX_SYS_fchownat                 C6OS_NR_fchownat
#define LX_SYS_fcntl                    C6OS_NR_fcntl
#define LX_SYS_fdatasync                C6OS_NR_fdatasync
#define LX_SYS_flock                    C6OS_NR_flock
#define LX_SYS_fork                     C6OS_NR_fork
#define LX_SYS_fstat                    C6OS_NR_fstat
#define LX_SYS_fstatfs                  C6OS_NR_fstatfs
#define LX_SYS_fsync                    C6OS_NR_fsync
#define LX_SYS_ftruncate                C6OS_NR_ftruncate
#define LX_SYS_futex                    C6OS_NR_futex
#define LX_SYS_get_mempolicy            C6OS_NR_get_mempolicy
#define LX_SYS_getcwd                   C6OS_NR_getcwd
#define LX_SYS_getdents64               C6OS_NR_getdents64
#define LX_SYS_getegid                  C6OS_NR_getegid
#define LX_SYS_geteuid                  C6OS_NR_geteuid
#define LX_SYS_getgid                   C6OS_NR_getgid
#define LX_SYS_getgroups                C6OS_NR_getgroups
#define LX_SYS_getitimer                C6OS_NR_getitimer
#define LX_SYS_getpeername              C6OS_NR_getpeername
#define LX_SYS_getpgid                  C6OS_NR_getpgid
#define LX_SYS_getpgrp                  C6OS_NR_getpgrp
#define LX_SYS_getpid                   C6OS_NR_getpid
#define LX_SYS_getppid                  C6OS_NR_getppid
#define LX_SYS_getpriority              C6OS_NR_getpriority
#define LX_SYS_getrandom                C6OS_NR_getrandom
#define LX_SYS_getrlimit                C6OS_NR_getrlimit
#define LX_SYS_getrusage                C6OS_NR_getrusage
#define LX_SYS_getsockname              C6OS_NR_getsockname
#define LX_SYS_getsockopt               C6OS_NR_getsockopt
#define LX_SYS_gettid                   C6OS_NR_gettid
#define LX_SYS_gettimeofday             C6OS_NR_gettimeofday
#define LX_SYS_getuid                   C6OS_NR_getuid
#define LX_SYS_inotify_add_watch        C6OS_NR_inotify_add_watch
#define LX_SYS_inotify_init             C6OS_NR_inotify_init
#define LX_SYS_inotify_init1            C6OS_NR_inotify_init1
#define LX_SYS_inotify_rm_watch         C6OS_NR_inotify_rm_watch
#define LX_SYS_ioctl                    C6OS_NR_ioctl
#define LX_SYS_kill                     C6OS_NR_kill
#define LX_SYS_landlock_create_ruleset  C6OS_NR_landlock_create_ruleset
#define LX_SYS_lchown                   C6OS_NR_lchown
#define LX_SYS_link                     C6OS_NR_link
#define LX_SYS_linkat                   C6OS_NR_linkat
#define LX_SYS_listen                   C6OS_NR_listen
#define LX_SYS_lseek                    C6OS_NR_lseek
#define LX_SYS_lstat                    C6OS_NR_lstat
#define LX_SYS_madvise                  C6OS_NR_madvise
#define LX_SYS_membarrier               C6OS_NR_membarrier
#define LX_SYS_memfd_create             C6OS_NR_memfd_create
#define LX_SYS_mkdir                    C6OS_NR_mkdir
#define LX_SYS_mkdirat                  C6OS_NR_mkdirat
#define LX_SYS_mknod                    C6OS_NR_mknod
#define LX_SYS_mknodat                  C6OS_NR_mknodat
#define LX_SYS_mlock                    C6OS_NR_mlock
#define LX_SYS_mmap                     C6OS_NR_mmap
#define LX_SYS_mprotect                 C6OS_NR_mprotect
#define LX_SYS_mremap                   C6OS_NR_mremap
#define LX_SYS_msync                    C6OS_NR_msync
#define LX_SYS_munlock                  C6OS_NR_munlock
#define LX_SYS_munmap                   C6OS_NR_munmap
#define LX_SYS_nanosleep                C6OS_NR_nanosleep
#define LX_SYS_newfstatat               C6OS_NR_newfstatat
#define LX_SYS_open                     C6OS_NR_open
#define LX_SYS_openat                   C6OS_NR_openat
#define LX_SYS_pipe                     C6OS_NR_pipe
#define LX_SYS_pipe2                    C6OS_NR_pipe2
#define LX_SYS_poll                     C6OS_NR_poll
#define LX_SYS_ppoll                    C6OS_NR_ppoll
#define LX_SYS_prctl                    C6OS_NR_prctl
#define LX_SYS_pread64                  C6OS_NR_pread64
#define LX_SYS_preadv                   C6OS_NR_preadv
#define LX_SYS_preadv2                  C6OS_NR_preadv2
#define LX_SYS_prlimit64                C6OS_NR_prlimit64
#define LX_SYS_pselect6                 C6OS_NR_pselect6
#define LX_SYS_pwrite64                 C6OS_NR_pwrite64
#define LX_SYS_pwritev                  C6OS_NR_pwritev
#define LX_SYS_pwritev2                 C6OS_NR_pwritev2
#define LX_SYS_read                     C6OS_NR_read
#define LX_SYS_readlink                 C6OS_NR_readlink
#define LX_SYS_readlinkat               C6OS_NR_readlinkat
#define LX_SYS_readv                    C6OS_NR_readv
#define LX_SYS_recvfrom                 C6OS_NR_recvfrom
#define LX_SYS_recvmsg                  C6OS_NR_recvmsg
#define LX_SYS_rename                   C6OS_NR_rename
#define LX_SYS_renameat                 C6OS_NR_renameat
#define LX_SYS_rmdir                    C6OS_NR_rmdir
#define LX_SYS_rseq                     C6OS_NR_rseq
#define LX_SYS_rt_sigaction             C6OS_NR_rt_sigaction
#define LX_SYS_rt_sigprocmask           C6OS_NR_rt_sigprocmask
#define LX_SYS_rt_sigreturn             C6OS_NR_rt_sigreturn
#define LX_SYS_rt_sigtimedwait          C6OS_NR_rt_sigtimedwait
#define LX_SYS_rt_tgsigqueueinfo        C6OS_NR_rt_tgsigqueueinfo
#define LX_SYS_sched_getaffinity        C6OS_NR_sched_getaffinity
#define LX_SYS_sched_setaffinity        C6OS_NR_sched_setaffinity
#define LX_SYS_sched_yield              C6OS_NR_sched_yield
#define LX_SYS_select                   C6OS_NR_select
#define LX_SYS_sendfile                 C6OS_NR_sendfile
#define LX_SYS_sendmsg                  C6OS_NR_sendmsg
#define LX_SYS_sendto                   C6OS_NR_sendto
#define LX_SYS_set_mempolicy            C6OS_NR_set_mempolicy
#define LX_SYS_set_robust_list          C6OS_NR_set_robust_list
#define LX_SYS_set_tid_address          C6OS_NR_set_tid_address
#define LX_SYS_setgid                   C6OS_NR_setgid
#define LX_SYS_sethostname              C6OS_NR_sethostname
#define LX_SYS_setitimer                C6OS_NR_setitimer
#define LX_SYS_setpgid                  C6OS_NR_setpgid
#define LX_SYS_setpriority              C6OS_NR_setpriority
#define LX_SYS_setrlimit                C6OS_NR_setrlimit
#define LX_SYS_setsid                   C6OS_NR_setsid
#define LX_SYS_setsockopt               C6OS_NR_setsockopt
#define LX_SYS_setuid                   C6OS_NR_setuid
#define LX_SYS_shutdown                 C6OS_NR_shutdown
#define LX_SYS_sigaltstack              C6OS_NR_sigaltstack
#define LX_SYS_signalfd4                C6OS_NR_signalfd4
#define LX_SYS_socket                   C6OS_NR_socket
#define LX_SYS_socketpair               C6OS_NR_socketpair
#define LX_SYS_stat                     C6OS_NR_stat
#define LX_SYS_statfs                   C6OS_NR_statfs
#define LX_SYS_statx                    C6OS_NR_statx
#define LX_SYS_symlink                  C6OS_NR_symlink
#define LX_SYS_symlinkat                C6OS_NR_symlinkat
#define LX_SYS_sync                     C6OS_NR_sync
#define LX_SYS_syncfs                   C6OS_NR_syncfs
#define LX_SYS_sysinfo                  C6OS_NR_sysinfo
#define LX_SYS_tgkill                   C6OS_NR_tgkill
#define LX_SYS_time                     C6OS_NR_time
#define LX_SYS_timerfd_create           C6OS_NR_timerfd_create
#define LX_SYS_timerfd_gettime          C6OS_NR_timerfd_gettime
#define LX_SYS_timerfd_settime          C6OS_NR_timerfd_settime
#define LX_SYS_tkill                    C6OS_NR_tkill
#define LX_SYS_truncate                 C6OS_NR_truncate
#define LX_SYS_umask                    C6OS_NR_umask
#define LX_SYS_uname                    C6OS_NR_uname
#define LX_SYS_unlink                   C6OS_NR_unlink
#define LX_SYS_unlinkat                 C6OS_NR_unlinkat
#define LX_SYS_utimensat                C6OS_NR_utimensat
#define LX_SYS_vfork                    C6OS_NR_vfork
#define LX_SYS_wait4                    C6OS_NR_wait4
#define LX_SYS_waitid                   C6OS_NR_waitid
#define LX_SYS_write                    C6OS_NR_write
#define LX_SYS_writev                   C6OS_NR_writev

/* mmap 的标志（只列用到的） */
#define LX_AT_EMPTY_PATH  0x1000ull
#define LX_AT_SYMLINK_NOFOLLOW 0x100ull
#define LX_MAP_SHARED     0x01ull
#define LX_MAP_PRIVATE    0x02ull
#define LX_MAP_FIXED      0x10ull
#define LX_MAP_ANONYMOUS  0x20ull
/* mremap(2) 标志 */
#define LX_MREMAP_MAYMOVE      1ull
#define LX_MREMAP_FIXED        2ull
/* memfd_create(2) 标志与 F_SEAL_* */
#define LX_MFD_CLOEXEC         0x0001u
#define LX_MFD_ALLOW_SEALING   0x0002u
#define LX_F_SEAL_SEAL         0x0001u
#define LX_F_SEAL_SHRINK       0x0002u
#define LX_F_SEAL_GROW         0x0004u
#define LX_F_SEAL_WRITE        0x0008u
#define LX_F_SEAL_FUTURE_WRITE 0x0010u

/* poll(2) 的事件位（与 Linux 一致） */
#define LX_POLLIN   0x0001
#define LX_POLLOUT  0x0004
#define LX_POLLERR  0x0008
#define LX_POLLHUP  0x0010
#define LX_POLLNVAL 0x0020

/* clone(2) 的共享标志（与 Linux 同值，只列用到的） */
#define LX_CLONE_VM              0x00000100ull
#define LX_CLONE_FS              0x00000200ull
#define LX_CLONE_FILES           0x00000400ull
#define LX_CLONE_SIGHAND         0x00000800ull
#define LX_CLONE_VFORK           0x00004000ull
#define LX_CLONE_THREAD          0x00010000ull
#define LX_CLONE_SETTLS          0x00080000ull
#define LX_CLONE_PARENT_SETTID   0x00100000ull
#define LX_CLONE_CHILD_CLEARTID  0x00200000ull
#define LX_CLONE_CHILD_SETTID    0x01000000ull

/* 信号编号（x86-64 Linux 原值） */
#define LX_SIGHUP   1
#define LX_SIGINT   2
#define LX_SIGQUIT  3
#define LX_SIGILL   4
#define LX_SIGTRAP  5
#define LX_SIGABRT  6
#define LX_SIGBUS   7
#define LX_SIGFPE   8
#define LX_SIGKILL  9
#define LX_SIGUSR1  10
#define LX_SIGSEGV  11
#define LX_SIGUSR2  12
#define LX_SIGPIPE  13
#define LX_SIGALRM  14
/* M53：ITIMER_VIRTUAL/PROF 到期信号 */
#define LX_SIGVTALRM 26
#define LX_SIGPROF  27
#define LX_SIGTERM  15
#define LX_SIGCHLD  17
#define LX_SIGCONT  18
#define LX_SIGSTOP  19
#define LX_SIGTSTP  20
#define LX_SIGTTIN  21
#define LX_SIGTTOU  22
#define LX_SIGURG   23
#define LX_SIGXCPU  24
#define LX_SIGWINCH 28

/* handler 的两个特殊值 + sigaction 标志（与 Linux 同值） */
#define LX_SIG_DFL       0ull
#define LX_SIG_IGN       1ull
#define LX_SA_SIGINFO    4ull
#define LX_SA_RESTORER   0x04000000ull
#define LX_SA_NODEFER    0x40000000ull
#define LX_SA_ONSTACK    0x08000000ull
#define LX_SA_RESTART    0x10000000ull

/* rt_sigprocmask 的 how */
#define LX_SIG_BLOCK     0ull
#define LX_SIG_UNBLOCK   1ull
#define LX_SIG_SETMASK   2ull

/* siginfo.si_code */
#define LX_SI_USER       0
#define LX_SI_KERNEL     (-0x80)

/* fallocate(2) 模式位 */
#define LX_FALLOC_FL_KEEP_SIZE   0x01u
#define LX_FALLOC_FL_PUNCH_HOLE  0x02u

/* accept4(288)/socket(41) 的标志 */
#define LX_SOCK_CLOEXEC     0x80000u
#define LX_SOCK_NONBLOCK    0x800u

/* M53：间隔定时器 */
#define LX_ITIMER_REAL      0u
#define LX_ITIMER_VIRTUAL   1u
#define LX_ITIMER_PROF      2u

/* flock 操作位（Linux 同值） */
#define LX_LOCK_SH           0x01u
#define LX_LOCK_EX           0x02u
#define LX_LOCK_NB           0x04u
#define LX_LOCK_UN           0x08u

/* RLIMIT_* 资源 id（Linux 通用） */
#define LX_RLIMIT_CPU        0u
#define LX_RLIMIT_FSIZE      1u
#define LX_RLIMIT_DATA       2u
#define LX_RLIMIT_STACK      3u
#define LX_RLIMIT_CORE       4u
#define LX_RLIMIT_RSS        5u
#define LX_RLIMIT_NPROC      6u
#define LX_RLIMIT_NOFILE     7u
#define LX_RLIMIT_MEMLOCK    8u
#define LX_RLIMIT_AS         9u
#define LX_RLIMIT_LOCKS     10u
#define LX_RLIMIT_SIGPENDING 11u
#define LX_RLIMIT_MSGQUEUE  12u
#define LX_RLIMIT_NICE      13u
#define LX_RLIMIT_RTPRIO    14u
#define LX_RLIMIT_RTTIME    15u
#define LX_NLIMITS          16u
#define LX_RLIM_INFINITY    (~0ull)

/* arch_prctl 的 code */
#define LX_ARCH_SET_FS    0x1002u
#define LX_ARCH_GET_FS    0x1003u

/* errno（负值返回） */
#define LX_EPERM   1
#define LX_ENOENT  2
#define LX_EBADF   9
#define LX_EFAULT  14
#define LX_ENOMEM  12
#define LX_EINVAL  22
#define LX_ENOSYS  38
#define LX_ENOTTY  25
#define LX_ENODEV  19
#define LX_EFBIG   27
#define LX_ENOEXEC 8
#define LX_ECHILD  10
#define LX_EAGAIN  11
#define LX_EPIPE   32
#define LX_EBUSY   16
#define LX_EMFILE  24
#define LX_ESRCH   3
#define LX_E2BIG   7
#define LX_EINTR   4
#define LX_ETIMEDOUT 110
#define LX_ENOTDIR 20
#define LX_ENAMETOOLONG 36
#define LX_EISDIR  21
#define LX_EEXIST  17
#define LX_EACCES  13
#define LX_EROFS   30
#define LX_ENOSPC  28
#define LX_EAFNOSUPPORT 97
#define LX_EOPNOTSUPP 95
#define LX_ENOPROTOOPT 92
#define LX_EIO     5
#define LX_ESPIPE  29
#define LX_ECONNREFUSED 111
#define LX_EADDRINUSE 98

/* 与 port/x86_64/user_entry.S 的压栈顺序严格对应（低地址在前）。 */
typedef struct {
    u64 r15;
    u64 r14;
    u64 r13;
    u64 r12;
    u64 r11;
    u64 r10;
    u64 r9;
    u64 r8;
    u64 rbp;
    u64 rdi;
    u64 rsi;
    u64 rdx;
    u64 rcx;
    u64 rbx;
    u64 rax;
} LxRegs;

/* 映像需要多少字节（max(p_offset+p_filesz)）；0 表示不是有效 ELF。
 * 内核据此决定从磁盘读多少扇区。 */
u64 lx_elf_image_size(u64 img_pa, u64 max_bytes);

/* L2/L4：装载一个 ELF64 映像到 as。ET_EXEC 忽略 base（vaddr 即绝对地址），
 * ET_DYN（PIE / ld.so）所有地址加 base。 */
u64 lx_elf_image(u32 node, u64 pa, u64 size);
int lx_elf_load(u64 as, u64 img_pa, u64 img_size, u64 base,
                u64 *o_entry, u64 *o_phdr, u64 *o_phnum, u64 *o_phentsize,
                u64 *o_brk_end);

/* 一步做完"装载主程序 + 解释器（若有）+ 建栈 + 登记进程"。
 * c6 侧只需要：lx_exec_prepare → lx_exec_entry/lx_exec_rsp → port_user_enter。 */
int lx_exec_prepare(u64 as, u64 img_pa, u64 img_size, const char *path);
/* 同上，但带完整 argv —— 用来跑 `sh -c '脚本'` 这类不依赖交互的确定性入口。 */
int lx_exec_preparev(u64 as, u64 img_pa, u64 img_size, const char *path,
                     const char *const *argv, u32 argc);
void lx_exec_arg1(const char *a);
int lx_exec_build_node(u64 as, u64 img_pa, u64 img_size, const char *path,
                      const char *const *argv, u32 argc,
                      const char *const *envp, u32 envc,
                      u64 *o_entry, u64 *o_rsp, u64 *o_brk, u32 node);

int lx_exec_build(u64 as, u64 img_pa, u64 img_size, const char *path,
                  const char *const *argv, u32 argc,
                  const char *const *envp, u32 envc,
                  u64 *o_entry, u64 *o_rsp, u64 *o_brk);
u64 lx_exec_entry(void);
u64 lx_exec_rsp(void);

/* 登记当前进程（系统调用层用）。 */
void lx_proc_init(u64 as, u64 brk_start);
u64  lx_proc_brk(void);

/* 只读 initramfs（newc cpio）+ fd 表 + 文件类系统调用。 */
int  lx_fs_init(u64 pa, u64 len);
void lx_fs_fd_reset(void);
u32  lx_fs_nodes(void);
u64  lx_fs_node_size(u32 i);
u64  lx_fs_node_data_pa(u32 i);
u32  lx_fs_node_mode(u32 i);
u64  lx_fs_openat(u64 dirfd, u64 upath, u64 flags, u64 mode);
/* cd / pwd：cwd 是内核里的一份（多进程共享，见 fs.c 的说明） */
u64  lx_fs_chdir(u64 upath);
const char *lx_fs_cwd(void);
void lx_fs_set_cwd(char *p);                        /* 切进程时换 cwd 指针 */
u64  lx_fs_read(u64 fd, u64 ubuf, u64 len);
u64  lx_fs_close(u64 fd);
u64  lx_fs_lseek(u64 fd, u64 off, u64 whence);
u64  lx_fs_fstat(u64 fd, u64 ustat);
u64  lx_fs_statat(u64 dirfd, u64 upath, u64 ustat, u64 flags);
u64  lx_fs_statx(u64 dirfd, u64 upath, u64 flags, u64 ustatx);
int  lx_fs_shared_pa(u64 fd, u64 off, u64 len, u64 *out_pa, u64 *out_pages);
u64  lx_fs_copy_file_range(u64 fd_in, u64 uoff_in, u64 fd_out,
                           u64 uoff_out, u64 len, u64 flags);
u64  lx_fs_fallocate(u64 fd, u64 mode, u64 off, u64 len);
u64  lx_fs_access(u64 upath, u64 mode);
u64  lx_fs_faccessat(u64 dirfd, u64 upath, u64 mode, u64 flags);
u64  lx_fs_fchdir(u64 fd);
u64  lx_fs_readlinkat(u64 dirfd, u64 upath, u64 ubuf, u64 bufsiz);  /* M56 */
/* M57：所有权/链接/设备节点族 */
u64  lx_fs_chownat(u64 dirfd, u64 upath, u64 uid, u64 gid, u32 nofollow);
u64  lx_fs_symlinkat(u64 oldpath, u64 newdirfd, u64 newpath);
u64  lx_fs_linkat(u64 olddirfd, u64 oldpath, u64 newdirfd, u64 newpath);
u64  lx_fs_mknodat(u64 dirfd, u64 upath, u64 mode, u64 dev);
u64  lx_fs_write(u64 fd, u64 ubuf, u64 len);
u64  lx_fs_getdents64(u64 fd, u64 ubuf, u64 len);
int  lx_vma_cow(u64 as, u64 va);
void lx_fmap_invalidate(const char *path);
void lx_fmap_note_copy(void);
u64  lx_fmap_page_get_lazy(const char *path, u64 off);
void lx_fmap_drop_all(void);
u64  lx_fmap_cached_pages(void);
void lx_fmap_note(u64 shared_pages, u64 total_pages);
u64  lx_fmap_page_get(u32 node, u64 off);
void lx_fmap_page_put(u32 node, u64 off, u64 pa);

u64  lx_fs_fd_size(u64 fd);
const char *lx_fs_fd_path(u64 fd);
u64 lx_fs_fd_node(u64 fd);
u64 lx_fs_fd_kind(u64 fd);
u64  lx_fs_pread(u64 fd, u64 ubuf, u64 len, u64 off);
u64  lx_fs_pwrite(u64 fd, u64 ubuf, u64 len, u64 off);
u64  lx_fs_preadv(u64 fd, u64 uiov, u64 cnt, u64 off);
u64  lx_fs_pwritev(u64 fd, u64 uiov, u64 cnt, u64 off);
u64  lx_fs_pread_k(u64 fd, u64 kdst, u64 len, u64 off);
/* M58：内核缓冲写（sendfile/copy_file_range 的中转页在内核堆，不过用户校验） */
u64  lx_fs_write_k(u64 fd, const u8 *ksrc, u64 len);
/* 内核侧路径查询（不做用户态权限检查）：给 ELF 加载器找解释器用。 */
u64  lx_fs_size_of(const char *path);
u64  lx_fs_pa_of(const char *path);

/* 系统调用分发（从汇编进来，可改写 r->rax 作为返回值）。 */
void lx_syscall(LxRegs *r);

/* 简易用户内存访问（L2：VMA 范围校验；L5 换 .extable + 缺页修复） */
int lx_user_ok(u64 va, u64 len, u32 prot);
u64 lx_copy_from_user(void *dst, u64 src, u64 len);

/* G2：设备 mmap 回调要用当前进程的地址空间句柄（sys.c 的 g_as）。 */
u64 lx_as_get(void);

#endif
