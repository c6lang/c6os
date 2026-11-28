/* L5 进程模型：每进程地址空间 / 内核栈 / fd 表 / 协作调度。
 *
 * 为什么是"协作"调度：ring3 里 RFLAGS.IF=0（还不收中断），所以进程切换只发生
 * 在系统调用的边界上。对 fork/exec/wait/pipe 这条路径足够：父进程 wait4 或者
 * 读空管道时主动让出 CPU，被唤醒后再从让出点继续。真正的抢占式调度要等
 * L5+ 的 IRQ_USER（时钟中断 + TSS 栈切换），届时这里只换 pick_next 的触发源。
 *
 * 进程表不是定长数组（M13-3b）：槽位指针数组与每个进程的内核栈都来自内核堆，
 * 随真实并发进程数增长，只有 LX_PROC_MAX_CAP 这个保护性上限。内核栈仍然在
 * 切换时**不做分配**——槽位建立时就把栈准备好，切换只是换 TSS.rsp0。
 */
#ifndef C6OS_LINUX_PROC_H
#define C6OS_LINUX_PROC_H

#include <c6os/linux_abi.h>

#define LX_PROC_MAX_CAP  4096u    /* 保护性上限，不是工程上限 */
#define LX_KSTACK_SIZE   8192ull

/* 进程状态 */
#define LX_P_FREE     0u
#define LX_P_READY    1u
#define LX_P_RUN      2u
#define LX_P_ZOMBIE   3u
#define LX_P_BLOCK    4u
#define LX_P_STOP     5u

/* 阻塞原因（M14-2）：只有 stall_check_ 需要区分，用来判断"停还是死等"。
 * 进程每次 lx_proc_block() 之前自己声明，醒来后置回 LX_WAIT_NONE。 */
#define LX_WAIT_NONE  0u
#define LX_WAIT_PIPE  1u
#define LX_WAIT_TTY   2u
#define LX_WAIT_CHILD 3u
#define LX_WAIT_FUTEX 4u
#define LX_WAIT_VFORK 5u

/* wait4 选项（Linux x86-64 的真实位值） */
#define LX_WNOHANG     1u
#define LX_WUNTRACED   2u
#define LX_WCONTINUED  8u
#define LX_WEXITED     4u                 /* waitid: WEXITED */
#define LX_WNOWAIT     0x1000000u         /* waitid: WNOWAIT（不收尸） */
/* __WALL：crashpad / gdb / strace 都用 wait4(pid, &st, __WALL, 0) 等调试事件。
 * 我们的等待语义是"进程表里全局扫描"，不需要 __WCLONE 那一套，但选项位必须
 * 认，否则直接 EINVAL（这就是 crashpad 之前拿不到 stop 的第一个原因）。 */
#define LX_WALL        0x40000000u

/* 作业控制 / SIGCHLD 的 si_code */
#define LX_CLD_EXITED    1
#define LX_CLD_KILLED    2
#define LX_CLD_DUMPED    3
#define LX_CLD_TRAPPED   4
#define LX_CLD_STOPPED   5
#define LX_CLD_CONTINUED 6

/* fd 表里的特殊标记（与 linux/fs.c 共用） */
#define LX_FD_NONE    0xffffffffffffffffull
#define LX_FD_CONSOLE 0xfffffffffffeull
#define LX_FD_ROOT    0xfffffffffffdull
/* /dev 下的设备节点号（M15-2），放在 node 字段，和特殊标记/普通节点不冲突 */
#define LX_DEV_NULL     0xfffffff0ull
#define LX_DEV_ZERO     0xfffffff1ull
#define LX_DEV_FULL     0xfffffff2ull
#define LX_DEV_RANDOM   0xfffffff3ull
#define LX_DEV_URANDOM  0xfffffff4ull

/* fd 种类 */
#define LX_FD_FILE    0u
#define LX_FD_PIPE_R  1u
#define LX_FD_PIPE_W  2u
#define LX_FD_VFS     3u   /* /tmp 等走内核 VFS（M9-4） */
#define LX_FD_DEV     4u   /* /dev 下设备（M15-2）：null/zero/full/random… */
#define LX_FD_EVENTFD 5u   /* eventfd2（M16-1b）：pos = 对象 id */
#define LX_FD_PROC    6u   /* procfs 虚拟文件（M17-1）：node = id, pos = 偏移 */
#define LX_FD_SOCK    7u   /* socket（M18）：node = SAL socket id */
#define LX_FD_EPOLL   8u   /* epoll（M20）：node = 对象 id */
#define LX_FD_TIMERFD 9u   /* timerfd（M21）：node = 对象 id */
#define LX_FD_SIGNALFD 10u /* signalfd（M22）：node = 对象 id */
#define LX_FD_UNIX    11u /* AF_UNIX socket（M25）：node = 对象 id */
#define LX_FD_PTY     12u /* pty 主/从（M45）：node = 对象 id，pos=0 主/1 从 */
#define LX_DEV_PTMX     0xfffffff3ull  /* /dev/ptmx 的 dev 哨兵 */

/* procfs 虚拟文件的 id（fs.c 内部生成内容） */
#define LX_PROC_meminfo   1u
#define LX_PROC_uptime    2u
#define LX_PROC_cpuinfo   3u
#define LX_PROC_status    4u
#define LX_PROC_cmdline   5u
#define LX_PROC_stat      6u
#define LX_PROC_pidstat   7u
#define LX_PROC_pidstatus 8u
#define LX_PROC_pidcmdline 9u
#define LX_PROC_mounts    10u
#define LX_PROC_netdev    11u
#define LX_PROC_inotify_watches 12u
#define LX_PROC_inotify_events  13u
#define LX_PROC_inotify_inst    14u
#define LX_PROC_self_maps       15u
#define LX_PROC_pwr_state       16u   /* /sys/power/state（G8：写 "mem" 触发 S3） */
#define LX_PROC_MAX       LX_PROC_pwr_state

/* 内核栈上的陷入帧：15 个通用寄存器（与 LxRegs 同序）+ 用户 RSP。
 * 顺序必须与 port/x86_64/user_entry.S 的压栈顺序逐字节一致，
 * 因为 x86_resume_user 直接把它当栈用。 */
typedef struct LxFrame {
    LxRegs r;
    u64    user_rsp;
} LxFrame;

/* fd 标志（fcntl F_GETFD/F_SETFD） */
#define LX_FD_CLOEXEC   0x01u

/* open 状态标志里被内核真正用到的位（fcntl F_GETFL/F_SETFL） */
#define LX_O_ACCMODE    0x03u
#define LX_O_RDONLY     0x00u
#define LX_O_WRONLY     0x01u
#define LX_O_RDWR       0x02u
#define LX_O_CREAT      0x040u
#define LX_O_TRUNC      0x200u
#define LX_O_APPEND     0x400u
#define LX_O_NONBLOCK   0x800u
#define LX_O_DIRECTORY  0x10000u
#define LX_O_CLOEXEC    0x80000u

typedef struct LxFile {
    u64 node;                 /* 文件节点号 / 管道号 / 特殊 fd 标记 */
    u64 pos;                  /* 文件读写位置 */
    u32 is_dir;
    u32 kind;                 /* LX_FD_FILE / LX_FD_PIPE_R / LX_FD_PIPE_W */
    u32 flags;                /* FD_CLOEXEC 等 fd 标志 */
    u32 oflags;               /* O_APPEND / O_NONBLOCK / 访问模式 */
    u32 lock;                 /* M52：flock 咨询锁类型（0/SH/EX），fork/dup 共享 fd 表 */
    u32 dev;                  /* G2：LX_FD_DEV 的 LxDev id（0=非设备）；node 存 OsFile* */
} LxFile;

/* 动态 fd 表（linux/fdt.c，M13-3a）。
 *
 * 以前 fd 是 PCB 里的定长数组（16 槽封顶），线程组靠"切换时整份抄给组长"假装
 * 共享。现在是一个带引用计数的对象：线程组共享同一份（clone 时 ref+1），fork
 * 才复制；容量按需倍增，槽位数组在内核堆里，不占内核镜像也没有编译期上限。 */
#define LX_FD_MAX_CAP  1024u

typedef struct LxFdTab {
    u32 refs;
    u32 cap;
    LxFile *ent;
} LxFdTab;

LxFdTab *lx_fdtab_new(void);
LxFdTab *lx_fdtab_copy(const LxFdTab *src);
void     lx_fdtab_ref(LxFdTab *t);
void     lx_fdtab_unref(LxFdTab *t);
int      lx_fdtab_grow(LxFdTab *t, u64 need);
u64      lx_fdtab_alloc(LxFdTab *t);          /* 无空闲槽返回 LX_FD_NONE */
LxFile  *lx_fdtab_get(LxFdTab *t, u64 fd);    /* 越界/空槽返回 0 */
void     lx_fdtab_release(LxFile *e);         /* 清空一个槽（fd 关闭时用） */
/* 表销毁前通知每个非空槽（管道要减 readers/writers）。fdt 不认识管道，走钩子。 */
void     lx_fdtab_set_free_hook(void (*fn)(LxFile *f));

/* L6：信号。内核侧 sa 的布局与 Linux 一致：{handler, flags, restorer, mask}，
 * 因为 glibc 的 sigaction() 就是这样转给 rt_sigaction(2) 的。
 *
 * LX_NSIG 是**数组维数**：Linux 合法信号号是 1..64（_NSIG=64），所以按信号号
 * 直接下标要 65 项。以前是 32，SIGRTMIN(34) 一来就越界。 */
#define LX_NSIG 65

typedef struct {
    u64 handler;
    u64 flags;
    u64 restorer;
    u64 mask;
} LxSigAction;

typedef struct LxProc {
    u32 state;
    u32 pid;                  /* 线程 id（gettid） */
    u32 tgid;                 /* 线程组 id（= 组长的 pid，即 getpid） */
    u32 ppid;
    u32 pad;
    u64 as;                   /* PML4 物理地址 */
    u64 kstack_top;           /* 内核栈顶（高地址，向低增长） */
    u64 ksp;                  /* 让出时保存的内核 RSP */
    LxFrame f;                /* 首次被调度时从这里恢复用户寄存器 */
    i64 code;                 /* 退出码（ZOMBIE 时有效） */
    u64 brk;
    u64 mmap_top;
    u64 fs_base;              /* TLS 基址：切进程时必须跟着换（MSR_FS_BASE 是全局的） */
    u64 set_tid;              /* set_tid_address / clone 的 CLEARTID 地址 */
    u64 clear_tid;
    u64 futex_key;            /* 阻塞时等的是哪个 futex（地址空间 + 用户地址） */
    u64 futex_deadline;       /* 带超时的 FUTEX_WAIT 截止时刻（port_cycles 纳秒）；0=无限 */
    u32 futex_timedout;       /* 到点由 lx_proc_alarm_check 置位，futex 返回 ETIMEDOUT */
    u64 blk_deadline;         /* poll/epoll/select 的阻塞超时（port_cycles 口径） */
    u32 dbg_wait;             /* 看门狗用：1=poll 2=epoll 0=无 */
    u32 dbg_n;                /* dbg_fds/dbg_ev 的有效条数 */
    u32 dbg_fds[6];           /* (fd << 8) | kind */
    u32 dbg_ev[6];            /* (events << 8) | rev */
    u64 sig_mask;                 /* 屏蔽字（bit sig-1） */
    u64 sig_pending;              /* 挂起（bit sig-1） */
    u64 alt_sp;                   /* sigaltstack */
    u64 alt_size;
    u32 alt_flags;
    u32 killed;                   /* wait4 状态：0=正常退出，1=被信号杀 */
    u32 in_syscall;               /* 1 = 正在内核里跑系统调用（定时器 IRQ 不切它） */
    u32 started;                  /* 已经进过用户态：陷入帧在内核栈顶，不在 f 里 */
    u32 irq_frame;                /* 当前活帧是"定时器中断帧"（20 个 qword） */
    u32 sig_code[LX_NSIG];
    LxSigAction sa[LX_NSIG];
    char cwd[96];                 /* 当前目录（不带前导 '/'，空串=根）：必须跟进程走 */
    char exe[128];                /* /proc/self/exe：execve 的真实路径 */
    char name[16];                /* prctl(PR_SET_NAME)：线程名（看门狗诊断用） */
    LxFdTab *fd;                  /* 动态 fd 表：线程组共享，fork 时复制 */
    u32 pgid;                     /* 进程组（B1：以前 setpgid 跟 chdir 共用一个 case） */
    u32 sid;                      /* 会话 */
    u32 wait_kind;                /* 阻塞原因（LX_WAIT_*），跨系统调用有效 */
    u32 vfork_child;              /* CLONE_VFORK：父进程在等哪个子进程 exec/exit */
    u32 stopsig;                  /* 停止它的信号：LX_P_STOP 时有效（=报告给父进程的 WSTOPSIG） */
    u32 resumed;                  /* 已用 SIGCONT 续过：下次上报走 WIFCONTINUED 而不是静默丢弃 */
    u32 job_pad;
    u32 intr;                     /* 醒来原因是"有信号待处理"（EINTR 的判据） */
    u32 intr_sig;                 /* 那个信号号：用来查 SA_RESTART */
    u64 cont_seen;                /* 续行已发生、还没被 wait4(WCONTINUED) 取走 */
    u64 alarm_deadline;           /* alarm(2)/ITIMER_REAL：TSC 截止时刻，0=没设 */
    u64 itimer_interval[3];       /* M53：三个 itimer 的周期（cycles），0=一次性 */
    u64 itimer_deadline[3];       /* M53：VIRTUAL/PROF 的截止（cycles）；REAL 用 alarm_deadline */
    u64 rlim[LX_NLIMITS];         /* M51：rlim_cur（fork 继承），~0=INFINITY */
    u64 rlim_max[LX_NLIMITS];     /* M51：rlim_max（硬上限） */
    i32 nice;                     /* getpriority/setpriority 的 nice 值 */
    u32 proc_pad;
    u32 exc_streak;               /* 连续无法解析的异常次数：>=3 直接按 SIGSEGV 杀 */
    u32 fpu_pad;
    /* M60：ptrace 调试通道（linux/ptrace.c）。
     * 进程表槽位是清零分配的，所以新进程天然"没被跟踪"。
     *   tracer_pid      调试者 pid（0 = 没被跟踪）
     *   ptrace_stop     1 = 有一个"停下"事件还没交给调试者
     *   ptrace_seen     wait4 已经上报过这次 stop（Linux 每个 stop 只报一次）
     *   ptrace_snap     ptrace_regs 里有一份停下瞬间的用户寄存器现场
     *   ptrace_in_stop  正卡在信号投递点的等待循环里（CONT 带的信号才有效）
     *   ptrace_regs     struct user_regs_struct 快照（x86-64 固定 27 个 qword） */
    u32 tracer_pid;
    u32 ptrace_stop;
    u32 ptrace_seen;
    u32 ptrace_snap;
    u32 ptrace_in_stop;
    u32 ptrace_resume_sig;
    u32 ptrace_opts;
    u32 ptrace_pad;
    u64 ptrace_regs[27];
    /* 用户态 FXSAVE 区（512B，必须 16 字节对齐）。抢占式多线程下 XMM/x87
     * 是进程私有上下文：少了它，一个线程的 SSE 运算会被另一个线程改掉。 */
    u8 fx_state[512] __attribute__((aligned(16)));
    /* 一次性诊断：本进程最近 16 个 syscall 号（exit_group 时打印）。 */
    u32 sc_ring[64];
    u32 sc_pos;
} LxProc;

/* 进程表与调度（linux/proc.c） */
void     lx_proc_attach(u64 as, u64 brk);      /* 把当前上下文登记成 0 号进程 */
u64      lx_proc_exe(char *out, u64 cap);      /* /proc/self/exe 当前路径 */
u64      lx_proc_exe_pid(u32 pid, char *out, u64 cap); /* /proc/<pid>/exe */
LxProc  *lx_cur_proc(void);
u32      lx_proc_list(u32 *out, u32 cap);        /* M58：活进程 pid 列表，给 /proc 目录用 */
void     lx_proc_yield(void);                  /* 系统调用末尾让出一次 */
void     lx_proc_block(void);                  /* 标 BLOCK 并立刻切走 */
u64      lx_proc_alarm(u64 secs);              /* alarm(2)：返回旧闹钟剩余秒数 */
void     lx_proc_alarm_check(void);            /* 到点投递 SIGALRM（resched_/tick 调用） */
u64      lx_proc_alarm_remain(void);            /* 当前进程最早的定时器还剩多少 cycles（0=没设） */
int      lx_proc_intr(void);                    /* 刚醒来是被信号叫醒的？ */
int      lx_proc_restart(void);                /* 该信号带 SA_RESTART？ */
int      lx_proc_wait_tick(void);              /* 自旋等待的节拍：闹钟 + 泵串口；1=有信号 */
int      lx_proc_wait_intr(void);              /* 自旋等待收尾：1=该返回 EINTR 了 */
int      lx_proc_sig_pending(void);            /* 有未屏蔽的待投递信号？ */
void     lx_proc_exit(u64 code);               /* 不返回 */
void     lx_sched_tick(void);
void     lx_sched_yield(void);
u64      lx_proc_fork(LxRegs *r);
u64      lx_proc_wait4(i64 pid, u64 ustatus, u64 options, u64 urusage);
u64      lx_proc_waitid(u64 idtype, u64 id, u64 uinfo, u64 options, u64 urusage);
u64      lx_proc_execve(u64 upath, u64 uargv, u64 uenvp, LxRegs *r);
u64      lx_proc_pipe2(u64 ufds, u64 flags);
u64      lx_proc_close(u64 fd);
u64      lx_proc_dup(u64 oldfd);
u64      lx_proc_dup2(u64 oldfd, u64 newfd);
u64      lx_proc_dup3(u64 oldfd, u64 newfd, u64 flags);
u64      lx_proc_fcntl(u64 fd, u64 cmd, u64 arg);
u64      lx_proc_readv(u64 fd, u64 uiov, u64 cnt);
u64      lx_proc_writev(u64 fd, u64 uiov, u64 cnt);
u64      lx_proc_setpgid(i64 pid, i64 pgid);
u64      lx_proc_getpgid(i64 pid);
u64      lx_proc_setsid(void);
u64      lx_proc_getpgrp(void);
u64      lx_proc_tcsetpgrp(i64 fd, i64 pgid);       /* 作业控制：前台组（M14-2） */
u64      lx_proc_tcgetpgrp(i64 fd);
/* 作业控制（linux/proc.c，M14-2）：sig.c 的停止/续行默认动作调这两个。 */
void     lx_proc_job_stop(u32 pid, u32 sig);       /* SIGSTOP/SIGTSTP/SIGTTIN/SIGTTOU */
void     lx_proc_job_cont(u32 pid);                /* SIGCONT：续行指定进程（组广播由 kill 负责） */
void     lx_proc_set_wait(u32 kind);               /* 声明本次阻塞原因（LX_WAIT_*） */
u32      lx_proc_fore(void);                      /* 当前前台进程组（0 = 没有作业控制） */
u64      lx_proc_read(u64 fd, u64 ubuf, u64 len);
u64      lx_proc_write(u64 fd, u64 ubuf, u64 len);
i64      lx_proc_poll(u64 ufds, u64 nfds, i64 timeout);
i64      lx_proc_select(i32 nfds, u64 rset, u64 wset, u64 eset, i64 timeout);
u64      lx_proc_eventfd2(u64 initval, u64 flags);
u64      lx_proc_eventfd_read(u64 fd, u64 ubuf, u64 len);
u64      lx_proc_eventfd_write(u64 fd, u64 ubuf, u64 len);
/* socket（linux/socket.c，M18）：C6OS_NET=0 时链接桩返回 -EAFNOSUPPORT */
u64      lx_sock_socket(u64 domain, u64 type, u64 proto);
u64      lx_sock_socketpair(u64 domain, u64 type, u64 proto, u64 usockvec);
u64      lx_sock_close(u64 sd);
u64      lx_sock_bind(u64 sd, u64 usockaddr, u64 ulen);
u64      lx_sock_connect(u64 sd, u64 usockaddr, u64 ulen);
u64      lx_sock_listen(u64 sd, u64 backlog);
u64      lx_sock_accept(u64 sd, u64 uaddr, u64 uaddrlen);
u64      lx_sock_sendto(u64 sd, u64 ubuf, u64 len, u64 flags,
                        u64 usockaddr, u64 ulen);
u64      lx_sock_recvfrom(u64 sd, u64 ubuf, u64 len, u64 flags,
                          u64 uaddr, u64 uaddrlen);
u64      lx_sock_send(u64 sd, u64 ubuf, u64 len, u64 flags);
u64      lx_sock_recv(u64 sd, u64 ubuf, u64 len, u64 flags);
u64      lx_sock_setsockopt(u64 sd, u64 level, u64 optname,
                            u64 uval, u64 optlen);
u64      lx_sock_getsockopt(u64 sd, u64 level, u64 optname,
                            u64 uval, u64 uoptlen);
u64      lx_sock_shutdown(u64 sd, u64 how);
u64      lx_sock_getpeername(u64 sd, u64 uaddr, u64 uaddrlen);
u64      lx_sock_getsockname(u64 sd, u64 uaddr, u64 uaddrlen);
/* SAL socket 的 fd 引用计数：dup2/fork/close 别名共用一份底层 socket。
 * 计数由 socket.c 维护；C6OS_NET=0 下是空操作。 */
void     lx_sock_ref(u64 sd);
void     lx_sock_drop(u64 sd);
/* M59：socket fd 上的网络 ioctl（SIOCGIF*），给 ifconfig 用 */
u64      lx_sock_ioctl(u64 sd, u64 req, u64 arg);
/* M23：sendmsg/recvmsg（iovec 展开，控制消息暂忽略） */
u64      lx_sock_sendmsg(u64 sd, u64 umsg, u64 flags);
u64      lx_sock_recvmsg(u64 sd, u64 umsg, u64 flags);
/* M24：轮询式网卡——等待路径每轮泵一次，收 ARP 应答/DNS 响应 */
void     lx_net_pump(void);
u16      lx_sock_poll_one(u64 sd);   /* 返回 LX_POLLIN/POLLOUT 等就绪位 */
/* M25：AF_UNIX socket（linux/afunix.c），复用主 fd 表 */
u64      lx_unix_socket(u64 type);
u64      lx_unix_socketpair(u64 type, u64 usockvec);
u64      lx_unix_bind(u64 fd, u64 uaddr, u64 ulen);
u64      lx_unix_connect(u64 fd, u64 uaddr, u64 ulen);
u64      lx_unix_listen(u64 fd, u64 backlog);
u64      lx_unix_accept(u64 fd, u64 uaddr, u64 uaddrlen);
u64      lx_unix_sendmsg(u64 fd, u64 umsg, u64 flags);
u64      lx_unix_recvmsg(u64 fd, u64 umsg, u64 flags);
u64      lx_unix_sendto(u64 fd, u64 ubuf, u64 len, u64 uaddr, u64 ulen);
u64      lx_unix_recvfrom(u64 fd, u64 ubuf, u64 len, u64 uaddr, u64 uaddrlen);
u64      lx_unix_close(u64 fd);
u64      lx_unix_shutdown(u64 fd, u64 how);      /* SHUT_RD/WR/RDWR 半关闭 */
u64      lx_unix_peercred(u64 fd, u64 ubuf, u64 uoptlen);  /* SO_PEERCRED */
u64      lx_unix_set_passcred(u64 fd, u64 on);             /* SO_PASSCRED */
u64      lx_unix_get_passcred(u64 fd);
/* AF_UNIX 对象的 fd 引用计数：dup2/fork/exec/SCM_RIGHTS 各加一份，
 * 最后一份 close 才断开对端并回收对象。 */
void     lx_unix_ref(u64 id);
void     lx_unix_drop(u64 id);
u16      lx_unix_poll(u64 id);
void     lx_unix_wake(void);
/* SCM_RIGHTS：把 fd 状态副本安装到当前进程 fd 表，并按 kind 增引用。
 * 返回新 fd 或负 errno。src 是 LxFile 值副本。 */
u64      lx_unix_fd_install(const LxFile *src);
void     lx_unix_fd_acquire(u32 node, u32 kind);
void     lx_sock_poll(int sd, u64 ubuf, u64 nfds); /* fill pollfd revents */
/* M19：busybox id/df/cat 依赖 */
u64      lx_proc_getgroups(u64 size, u64 ugroups);
u64      lx_proc_sysinfo(u64 ubuf);
u64      lx_proc_sendfile(u64 outfd, u64 infd, u64 uoff, u64 count);
/* M20：epoll（linux/proc.c） */
u64      lx_epoll_create1(u64 flags);
u64      lx_epoll_ctl(u64 efd, u64 op, u64 fd, u64 uev);
u64      lx_epoll_wait(u64 efd, u64 uevents, u64 maxevents, i64 timeout);
/* M21：timerfd */
u64      lx_timerfd_create(u64 clockid, u64 flags);
u64      lx_timerfd_settime(u64 fd, u64 flags, u64 unew, u64 uold);
u64      lx_timerfd_gettime(u64 fd, u64 ucur);
u64      lx_timerfd_read(u64 fd, u64 ubuf, u64 len);
void     lx_timerfd_check(void);
/* M22：signalfd */
u64      lx_signalfd4(u64 fd, u64 umask, u64 masklen, u64 flags);
u64      lx_signalfd_read(u64 fd, u64 ubuf, u64 len);
/* sig.c 投递时把被 signalfd 监控的信号转入队列；返回 1=已转走 */
int      lx_signalfd_queue(u64 sig, u64 code, u64 pid);
void     lx_proc_exit_sig(u32 sig);
void     lx_proc_exit_group(u64 code);
void     lx_sched_preempt(void);
u64      lx_proc_clone_thread(LxRegs *r, u64 flags, u64 child_stack, u64 ptid,
                              u64 ctid, u64 tls);
u64      lx_proc_set_tid_address(u64 ptr);
u64      lx_futex(u64 uaddr, u32 op, u32 val, u64 utime, u64 uaddr2, u64 val3);
u32      lx_proc_tgid(void);
u32      lx_proc_tid(void);
LxProc  *lx_proc_find(i64 pid);
void     lx_proc_wake(LxProc *p);
void     lx_proc_wake_all(void);      /* G2：设备（evdev）有数据/空间时唤醒等待者 */
/* M60：以 LX_P_STOP 状态让出 CPU，直到被 SIGCONT / PTRACE_CONT 置回 READY。
 * 和 lx_proc_block() 的唯一区别是状态字：停止态不进 pick_next_，wait4 的
 * WUNTRACED/__WALL 分支也认它。 */
void     lx_proc_block_stop(void);

/* ---- M60：ptrace（linux/ptrace.c）--------------------------------------
 * 系统调用号（x86-64）放在这里和实现一起，因为 ptrace 的请求号/结构布局
 * 本身就是这份实现的一部分。 */
#define LX_SYS_ptrace 101
#define LX_PTRACE_REGS_N 27u              /* struct user_regs_struct 的 qword 数 */

/* ptrace(2)：req/pid/addr/data 都是系统调用原样传进来的四个参数。
 * 返回值遵循 Linux 约定（0 / 正向数据 / 负 errno）。 */
u64  lx_ptrace(u64 req, i64 pid, u64 addr, u64 data);
/* 信号投递点（linux/sig.c 的 deliver_）在真正投递之前调用：
 * 若当前进程被跟踪，就把现场交给调试者并停住，直到 PTRACE_CONT。
 * 返回续行时要投递的信号号（0 = 调试者要求吞掉）。 */
int  lx_ptrace_signal_stop(LxProc *p, const LxRegs *r, u64 rip, u64 rsp,
                           u64 rflags, u32 sig);

/* L6 信号（linux/sig.c） */
void lx_sig_reset(LxProc *p);
void lx_sig_fork(LxProc *p, const LxProc *par);
void lx_sig_exec(LxProc *p);
u64  lx_sig_action(u32 sig, u64 uact, u64 uold);
u64  lx_sig_procmask(u32 how, u64 uset, u64 uold);
u64  lx_sig_altstack(u64 uss, u64 uoss);
u64  lx_sig_timedwait(u64 uset, u64 uinfo, u64 utimeout, u64 sigsetsize);  /* M55 */
void lx_sig_send_one(LxProc *t, u32 sig, int to_group);   /* 投递给单个进程 */
int  lx_proc_send(i64 pid, u32 sig);                      /* kill(2) 选目标 + 广播 */
u64  lx_sig_return(LxRegs *r);
void lx_sig_deliver_frame(LxProc *p, LxFrame *f);
int  lx_sig_deliver_exc(LxProc *p, LxRegs *r, u64 cr2, u32 vec);

/* 内存状态随进程切换（linux/sys.c 提供） */
u64  lx_brk_get(void);
void lx_brk_set(u64 v);
u64  lx_mmap_top_get(void);
void lx_mmap_top_set(u64 v);
void lx_set_as(u64 as);
u64  lx_console_write(u64 fd, u64 ubuf, u64 len);
u64  lx_console_put(u64 ubuf, u64 len);             /* 按 node 判定后直写控制台 */
void lx_fs_set_fdtab(LxFdTab *t);                  /* linux/fs.c */
LxFdTab *lx_fs_get_fdtab(void);                    /* 登记进程时接管兜底表 */
void lx_fs_release_vfs(LxFile *f);                 /* 按 fd 槽回收 VFS 句柄 */
void lx_fs_ref_ent(const LxFile *f);               /* dup2：加一份句柄引用 */
void lx_proc_ref_ent(const LxFile *f);             /* SCM_RIGHTS：句柄层引用 +1 */
void lx_unix_dbg(u64 id, u64 *peer, u64 *count, u64 *shut);

/* G8：S3 挂起/恢复（linux/pm.c）。返回 0 = 已恢复；负数 = 失败原因。 */
int  lx_pm_suspend(void);
u64  lx_pm_suspend_count(void);   /* 看门狗诊断 */
void lx_unix_dump_all(void);                                   /* 看门狗：整表诊断 */
void lx_proc_dump_all(void);       /* 按需 dump 全进程/线程（私有 syscall 0x2c6） */
void lx_proc_dump_later(u64 secs); /* N 秒后 dump（私有 syscall 0x2c6 带参数） */
void lx_proc_dump_periodic(void);  /* 每 5s dump 一次，最多 4 次 */
void lx_proc_preempt_deferred(void);  /* 系统调用出口：补上推迟的抢占 */
void lx_fs_ref_fdtab(LxFdTab *t);                  /* fork：新表逐槽加引用 */
/* M15：写类/属性类 syscall（linux/fs.c；sys.c 只做分派） */
u64  lx_fs_mkdirat(u64 dirfd, u64 upath, u64 mode);
u64  lx_fs_rmdir(u64 upath);
u64  lx_fs_unlinkat(u64 dirfd, u64 upath, u64 flags);
u64  lx_fs_renameat(u64 odirfd, u64 oldpath, u64 ndirfd, u64 newpath);
u64  lx_fs_ftruncate(u64 fd, u64 len);
u64  lx_fs_truncate(u64 upath, u64 len);
u64  lx_fs_memfd_create(const char *name, u32 flags);
u64  lx_fs_seals(u64 fd, u32 cmd, u32 seals);
u64  lx_fs_chmod(u64 upath, u64 mode);
u64  lx_fs_chmod_pathat(u64 dirfd, u64 upath, u64 mode);
u64  lx_fs_statfs(u64 upath, u64 ubuf);          /* x86-64 struct statfs, 120B */
u64  lx_fs_fstatfs(u64 fd, u64 ubuf);            /* 同上，路径来自已打开的 fd */
u64  lx_fs_utimensat(u64 dirfd, u64 upath, u64 times);

/* ---- 串口控制台的行规程（linux/tty.c，M12）----------------------------
 * 默认关着：fd 0 以前是"永远 EOF"，L2..L6 的既有验收（busybox sh 的管道
 * 那套）依赖这个行为。要让 0 号 fd 变成真终端，init 里显式调 lx_tty_init()。 */
void lx_tty_init(void);
u32  lx_tty_enabled(void);
u32  lx_tty_pump(void);                           /* 泵一次串口，返回吃到的字节数 */
u32  lx_tty_ready(void);                          /* 有整行可读 / 有 EOF 挂起 */
u64  lx_tty_read(u64 ubuf, u64 len, void (*yield_fn)(void));
u64  lx_tty_write(u64 ubuf, u64 len);             /* 输出侧：应答 ESC[6n 等 DSR */
u64  lx_console_put_k(u64 kbuf, u64 len);         /* M58：内核缓冲写控制台，不查用户权限 */
i64  lx_tty_ioctl(u64 fd, u64 req, u64 arg);

/* ---- pty（linux/pty.c，M45）：/dev/ptmx + /dev/pts/N ------------------- */
u64  lx_pty_open_master(void);              /* 返回 LxFile.node（对象 id）或负 errno */
u64  lx_pty_open_slave(u64 id);             /* 打开从设备，返回 node 或负 errno */
u64  lx_pty_read(u64 node, u64 ubuf, u64 len, u32 is_master);
u64  lx_pty_write(u64 node, u64 ubuf, u64 len, u32 is_master);
u64  lx_pty_write_k(u64 node, u64 kbuf, u64 len, u32 is_master);   /* M58：内核缓冲 */
void lx_pty_close(u64 node, u32 is_master);
i64  lx_pty_ioctl(u64 node, u64 req, u64 arg, u32 is_master);
u32  lx_pty_is_tty(u64 node);

#endif
