/* linux/ptrace.c — M60：调试通道（ptrace）
 *
 * 为什么要它：Chrome 131 的 renderer/zygote 子进程在 chromium 文本段里执行
 * `int3`（SIGTRAP）崩溃，browser 随后在 IMMEDIATE_CRASH() sled 上跟着崩。
 * 现场的"崩溃在哪个函数、谁调的"只有 crashpad 能给出，而 crashpad 在 Linux
 * 上取栈的唯一通道就是 ptrace：handler 进程 attach 上崩溃进程，读寄存器
 * （PTRACE_GETREGS）和栈内存（PTRACE_PEEKDATA/PEEKTEXT）。以前 ptrace 全部
 * 落到 sys.c 的 default → ENOSYS，crashpad 直接放弃：
 *
 *   scoped_ptrace_attach.cc(27)] ptrace: Function not implemented (38)
 *
 * 实现范围（按 crashpad 的实际用法，不多做）：
 *   - PTRACE_TRACEME / PTRACE_ATTACH / PTRACE_SEIZE：建立调试关系
 *   - attach-stop：目标进入"被调试停住"状态，调试者用
 *     wait4(pid, &st, __WALL, 0) 收到 WIFSTOPPED + WSTOPSIG
 *   - PTRACE_CONT / PTRACE_DETACH：续行（带信号则投递，不带则吞掉）
 *   - PTRACE_GETREGS / PTRACE_GETREGSET(NT_PRSTATUS)：struct user_regs_struct
 *   - PTRACE_PEEKTEXT / PTRACE_PEEKDATA / PTRACE_POKEDATA：跨地址空间读写
 *   - PTRACE_GETSIGINFO / SETOPTIONS / INTERRUPT：crashpad 的握手请求
 *
 * 调度模型的决定性前提：这个内核是**协作调度**的，任何时刻只有当前进程在跑，
 * 别的进程要么 READY/BLOCK 要么 STOP。于是"停下某个进程"不需要抢占信号：
 * 把它的状态置成 LX_P_STOP（pick_next_ 就不再挑它），下次它被调度之前都会
 * 停在那儿。只有"自己在自己上下文里停下"（信号投递点）才需要主动让出 CPU，
 * 走 lx_proc_block_stop()。
 *
 * 与 Linux 的两处刻意简化（写在这里免得后来人当成 bug）：
 *   1) 只做"整进程"级 attach，不逐个线程 attach（PTRACE_O_TRACECLONE 等
 *      ptrace event 不实现，SETOPTIONS 只记录不生效）；
 *   2) PTRACE_SYSCALL / PTRACE_SINGLESTEP 没有 syscall/单步停止点。
 */
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "c6os/linux_vma.h"
#include "c6os/port.h"

/* ---- 请求号（Linux x86-64）-------------------------------------------- */
#define LX_PTRACE_TRACEME     0u
#define LX_PTRACE_PEEKTEXT    1u
#define LX_PTRACE_PEEKDATA    2u
#define LX_PTRACE_PEEKUSER    3u
#define LX_PTRACE_POKETEXT    4u
#define LX_PTRACE_POKEDATA    5u
#define LX_PTRACE_POKEUSER    6u
#define LX_PTRACE_CONT        7u
#define LX_PTRACE_KILL        8u
#define LX_PTRACE_SINGLESTEP  9u
#define LX_PTRACE_GETREGS     12u
#define LX_PTRACE_SETREGS     13u
#define LX_PTRACE_GETFPREGS   14u
#define LX_PTRACE_SETFPREGS   15u
#define LX_PTRACE_ATTACH      16u
#define LX_PTRACE_DETACH      17u
#define LX_PTRACE_SYSCALL     24u
#define LX_PTRACE_SETOPTIONS  0x4200u
#define LX_PTRACE_GETEVENTMSG 0x4201u
#define LX_PTRACE_GETSIGINFO  0x4202u
#define LX_PTRACE_SETSIGINFO  0x4203u
#define LX_PTRACE_GETREGSET   0x4204u
#define LX_PTRACE_SETREGSET   0x4205u
#define LX_PTRACE_SEIZE       0x4206u
#define LX_PTRACE_INTERRUPT   0x4207u
#define LX_PTRACE_LISTEN      0x4208u

#define LX_NT_PRSTATUS   1u
#define LX_NT_FPREGSET   2u

/* user_regs_struct 的 27 个 qword 下标（x86-64 固定顺序） */
#define G_R15      0
#define G_R14      1
#define G_R13      2
#define G_R12      3
#define G_RBP      4
#define G_RBX      5
#define G_R11      6
#define G_R10      7
#define G_R9       8
#define G_R8       9
#define G_RAX     10
#define G_RCX     11
#define G_RDX     12
#define G_RSI     13
#define G_RDI     14
#define G_ORIG_RAX 15
#define G_RIP     16
#define G_CS      17
#define G_EFLAGS  18
#define G_RSP     19
#define G_SS      20
#define G_FSBASE  21
#define G_GSBASE  22
#define G_DS      23
#define G_ES      24
#define G_FS      25
#define G_GS      26
#define LX_REGS_N 27ull
#define LX_REGS_BYTES (LX_REGS_N * 8ull)     /* 216：crashpad 的 sizeof(user_regs_struct) */

/* 本内核的段选择子（port/x86_64/linux.c：0x28|3 代码 / 0x20|3 数据） */
#define LX_USER_CS 0x2bull
#define LX_USER_SS 0x23ull

/* 内核栈顶陷入帧的相对位置（见 port/x86_64/user_entry.S）：
 *   syscall 通道：15 个通用寄存器 + 用户 RSP        = 16 qword = 128B
 *   定时器中断  ：15 个通用寄存器 + RIP/CS/RFL/RSP/SS = 20 qword = 160B
 * 栈顶固定是 p->kstack_top —— 每次陷入都重新从它开始压。 */
#define LX_FRAME_SYSCALL 128ull
#define LX_FRAME_IRQ     160ull

static void put_dec_(u64 v)
{
    char b[24];
    u32 k = 0u;

    if (v == 0ull) {
        port_putc('0');
        return;
    }
    while (v > 0ull && k < 23u) {
        b[k] = (char)('0' + (int)(v % 10ull));
        v /= 10ull;
        k++;
    }
    while (k > 0u) {
        k--;
        port_putc((int)b[k]);
    }
}

static void put_hex_(u64 v)
{
    int i;

    for (i = 60; i >= 0; i -= 4) {
        port_putc("0123456789abcdef"[(v >> (u8)i) & 0xfull]);
    }
}

static u64 neg_(u64 e)
{
    return (u64)0 - e;
}

/* ---- 寄存器视图 -------------------------------------------------------- */

static void zero_regs_(u64 *g)
{
    u64 i;

    for (i = 0ull; i < LX_REGS_N; i++) {
        g[i] = 0ull;
    }
    g[G_ORIG_RAX] = (u64)0 - 1ull;         /* 非系统调用停止点：Linux 报 -1 */
    g[G_CS] = LX_USER_CS;
    g[G_SS] = LX_USER_SS;
}

static void from_lxregs_(const LxRegs *r, u64 rip, u64 rsp, u64 rfl, u64 *g)
{
    g[G_R15] = r->r15;
    g[G_R14] = r->r14;
    g[G_R13] = r->r13;
    g[G_R12] = r->r12;
    g[G_R11] = r->r11;
    g[G_R10] = r->r10;
    g[G_R9] = r->r9;
    g[G_R8] = r->r8;
    g[G_RBP] = r->rbp;
    g[G_RBX] = r->rbx;
    g[G_RAX] = r->rax;
    g[G_RCX] = r->rcx;
    g[G_RDX] = r->rdx;
    g[G_RSI] = r->rsi;
    g[G_RDI] = r->rdi;
    g[G_RIP] = rip;
    g[G_RSP] = rsp;
    g[G_EFLAGS] = rfl;
}

/* 把目标进程"现在停在哪"翻译成一份 user_regs_struct。
 *
 * 三条来源，按优先级：
 *   1) 定时器抢占的活帧（irq_frame=1）：栈顶是 [15 regs][RIP CS RFLAGS RSP SS]；
 *   2) 阻塞在系统调用里：栈顶是 syscall 通道的 LxFrame（RIP 在 rcx、RFLAGS 在 r11）；
 *   3) 还没跑过（fork 出来的新进程）：寄存器快照在 p->f 里。
 * 这三种都是"内核在陷入时留在该进程自己内核栈上的真现场"，比任何猜测都准。 */
static void regs_from_kstack_(const LxProc *p, u64 *g)
{
    zero_regs_(g);
    if (p->started == 0u) {
        from_lxregs_(&p->f.r, p->f.r.rcx, p->f.user_rsp, p->f.r.r11, g);
        return;
    }
    if (p->kstack_top == 0ull) {
        return;
    }
    if (p->irq_frame != 0u) {
        const u64 *f = (const u64 *)(p->kstack_top - LX_FRAME_IRQ);

        from_lxregs_((const LxRegs *)f, f[15], f[18], f[17], g);
        return;
    }
    {
        /* LxRegs 的内存顺序（低地址在前）：r15 r14 r13 r12 r11 r10 r9 r8 rbp
         * rdi rsi rdx rcx rbx rax，后面紧跟 user_rsp。syscall 通道里
         * RCX=返回 RIP（下标 12）、R11=用户 RFLAGS（下标 4）。 */
        const u64 *f = (const u64 *)(p->kstack_top - LX_FRAME_SYSCALL);

        from_lxregs_((const LxRegs *)f, f[12], f[15], f[4], g);
    }
}

/* GETREGS 用的那份：有"停下时抓的现场"就用它（信号投递点抓的才是崩溃现场，
 * 内核栈上那时已经被 handler 改过了）。 */
static void regs_of_(const LxProc *p, u64 *g)
{
    u64 i;

    if (p->ptrace_stop != 0u && p->ptrace_snap != 0u) {
        for (i = 0ull; i < LX_REGS_N; i++) {
            g[i] = p->ptrace_regs[i];
        }
        g[G_FSBASE] = p->fs_base;
        return;
    }
    regs_from_kstack_(p, g);
    g[G_FSBASE] = p->fs_base;
}

/* ---- 跨地址空间读写 ----------------------------------------------------
 *
 * 用户内存属于目标进程的页表：CR3 现在还是调试者的。直接 deref 会读到调试者
 * 自己的地址空间（或者干脆 #PF）。所以照 switch_to_ 的做法临时换 CR3 ——
 * 内核代码/栈都在恒等映射与共享直接映射窗口里（port/x86_64/mmu.c build_as），
 * 换页表不会影响正在执行的这段内核代码。 */
static u64 cur_as_(void)
{
    LxProc *c = lx_cur_proc();

    return (c != (LxProc *)0) ? c->as : 0ull;
}

static int tgt_read_(LxProc *t, u64 addr, u64 len, void *dst)
{
    u64 as = cur_as_();
    u8 *d = (u8 *)dst;
    u64 i;

    if (t->as == 0ull) {
        return 0;
    }
    if (port_as_user_range_ok(t->as, addr, len, C6OS_PROT_R) == 0) {
        /* 惰性匿名页还没挂 PTE：Linux 的 PEEKDATA 会顺手把它补上（这里读到的
         * 是刚清零的匿名页），而不是报 EIO。VMA 不承诺这段地址就还是失败。 */
        if (lx_vma_fault_range(t->as, addr, addr + len, C6OS_PROT_R) == 0 ||
            port_as_user_range_ok(t->as, addr, len, C6OS_PROT_R) == 0) {
            return 0;
        }
    }
    if (t->as != as) {
        port_as_activate(t->as);
    }
    for (i = 0ull; i < len; i++) {
        d[i] = *(const volatile u8 *)(addr + i);
    }
    if (t->as != as && as != 0ull) {
        port_as_activate(as);
    }
    return 1;
}

static int tgt_write_(LxProc *t, u64 addr, u64 len, const void *src)
{
    u64 as = cur_as_();
    const u8 *s = (const u8 *)src;
    u64 i;

    if (t->as == 0ull) {
        return 0;
    }
    if (port_as_user_range_ok(t->as, addr, len, C6OS_PROT_W) == 0) {
        if (lx_vma_fault_range(t->as, addr, addr + len, C6OS_PROT_W) == 0 ||
            port_as_user_range_ok(t->as, addr, len, C6OS_PROT_W) == 0) {
            return 0;
        }
    }
    if (t->as != as) {
        port_as_activate(t->as);
    }
    for (i = 0ull; i < len; i++) {
        *(volatile u8 *)(addr + i) = s[i];
    }
    if (t->as != as && as != 0ull) {
        port_as_activate(as);
    }
    return 1;
}

/* ---- 调试关系与停止状态 ------------------------------------------------- */

/* 一次性诊断：真实 crashpad 在 guest 里到底调了哪些请求。每种只打第一条，
 * 串口不会被刷爆；留着对后续排查很有用（谁 attach、读的是哪段栈）。 */
static u32 g_log_regs_;
static u32 g_log_peek_;
static u32 g_log_sig_;

static LxProc *tracee_(i64 pid)
{
    LxProc *t;

    if (pid <= 0) {
        return (LxProc *)0;
    }
    t = lx_proc_find(pid);
    if (t == (LxProc *)0 || t->state == LX_P_FREE || t->state == LX_P_ZOMBIE) {
        return (LxProc *)0;
    }
    return t;
}

/* 叫醒调试者：它多半正阻塞在 wait4(__WALL) 里。必须在把目标置成 STOP、
 * 自己让出 CPU **之前**做，否则 resched_ 找不到可运行进程时谁来推进？ */
static void wake_tracer_(LxProc *t)
{
    LxProc *tr;

    if (t->tracer_pid == 0u) {
        return;
    }
    tr = lx_proc_find((i64)t->tracer_pid);
    if (tr == (LxProc *)0 || tr->state == LX_P_FREE || tr == t) {
        t->tracer_pid = 0u;               /* 调试者没了：自动解除，别挂死 */
        t->ptrace_stop = 0u;
        return;
    }
    lx_proc_wake(tr);
}

/* 让目标停住（不再被 pick_next_ 选中），并挂上"有一个 stop 事件待上报"。 */
static void stop_tracee_(LxProc *t, u32 sig, int force_stop)
{
    if (force_stop != 0) {
        regs_from_kstack_(t, t->ptrace_regs);
        t->ptrace_snap = 1u;
    }
    t->ptrace_stop = 1u;
    t->ptrace_seen = 0u;
    t->ptrace_resume_sig = 0u;
    t->stopsig = sig;
    t->state = LX_P_STOP;
    wake_tracer_(t);
}

/* 续行：清停止事件、把状态放回可调度。带 sig 就让它在下一次投递点被投递。 */
static void resume_tracee_(LxProc *t, u32 sig)
{
    t->ptrace_stop = 0u;
    t->ptrace_seen = 0u;
    t->ptrace_snap = 0u;
    t->stopsig = 0u;
    if (t->ptrace_in_stop != 0u) {
        t->ptrace_resume_sig = sig;       /* 停顿点会把它投递出去（0 = 丢弃） */
    }
    if (t->state == LX_P_STOP) {
        t->state = LX_P_READY;
    }
    lx_proc_wake(t);
}

/* ---- 信号投递点：Linux 的 signal-delivery-stop --------------------------
 *
 * sig.c 在真正投递之前调用。返回"续行时要投递的信号号"，0 = 丢弃该信号
 * （调试者 PTRACE_CONT 时 sig=0）。没被跟踪时原样返回 sig。
 *
 * 这里必须**让出 CPU**：投递点在当前进程自己的上下文里（系统调用返回或异常
 * 处理中），光把状态改成 LX_P_STOP 是拦不住它继续跑用户代码的。 */
int lx_ptrace_signal_stop(LxProc *p, const LxRegs *r, u64 rip, u64 rsp,
                          u64 rflags, u32 sig)
{
    if (p == (LxProc *)0 || p->tracer_pid == 0u) {
        return (int)sig;
    }
    if (p->ptrace_snap == 0u) {
        zero_regs_(p->ptrace_regs);
        from_lxregs_(r, rip, rsp, rflags, p->ptrace_regs);
    }
    p->ptrace_snap = 1u;
    p->ptrace_stop = 1u;
    p->ptrace_seen = 0u;
    p->ptrace_resume_sig = 0u;
    p->ptrace_in_stop = 1u;
    p->stopsig = sig;
    port_puts("\n[ptrace] stop pid=");
    put_dec_((u64)p->pid);
    port_puts(" sig=");
    put_dec_((u64)sig);
    port_puts(" rip=");
    put_hex_(rip);
    port_puts(" rsp=");
    put_hex_(rsp);
    port_puts("\n");
    while (p->ptrace_stop != 0u) {
        if (p->tracer_pid == 0u) {
            break;                        /* 调试者消失：不再等 */
        }
        wake_tracer_(p);
        if (p->tracer_pid == 0u) {
            break;
        }
        lx_proc_block_stop();             /* LX_P_STOP 状态让出 CPU */
    }
    {
        u32 keep = p->ptrace_resume_sig;

        p->ptrace_in_stop = 0u;
        p->ptrace_resume_sig = 0u;
        return (int)keep;
    }
}

/* ---- 各请求实现 -------------------------------------------------------- */

static u64 do_attach_(LxProc *self, i64 pid, int want_stop)
{
    LxProc *t = tracee_(pid);

    if (t == (LxProc *)0) {
        return neg_((u64)LX_ESRCH);
    }
    if (t == self) {
        return neg_((u64)LX_EINVAL);      /* 自己 attach 自己没意义 */
    }
    if (t->tracer_pid != 0u && t->tracer_pid != self->pid) {
        return neg_((u64)LX_EPERM);       /* 已经有别的调试者 */
    }
    t->tracer_pid = self->pid;
    t->ptrace_opts = 0u;
    if (want_stop != 0) {
        /* PTRACE_ATTACH：目标立刻进入 SIGSTOP 停止，等 wait4 上报。
         * snapshot 用内核栈上的真现场 —— 之后调试者读到的 RIP/RSP 就是
         * 这个线程此刻所在的位置。 */
        stop_tracee_(t, (u32)LX_SIGSTOP, 1);
    } else {
        /* PTRACE_SEIZE：不打断目标，等 PTRACE_INTERRUPT。 */
        t->ptrace_stop = 0u;
        t->ptrace_seen = 0u;
        t->ptrace_snap = 0u;
    }
    port_puts("\n[ptrace] attach pid=");
    put_dec_((u64)t->pid);
    port_puts(" tracer=");
    put_dec_((u64)self->pid);
    port_puts(want_stop != 0 ? "\n" : " seize\n");
    return 0ull;
}

static u64 peek_word_(LxProc *t, u64 addr, u64 udst)
{
    u64 v = 0ull;

    if (tgt_read_(t, addr, 8ull, &v) == 0) {
        return neg_((u64)LX_EIO);
    }
    if (g_log_peek_ == 0u) {
        g_log_peek_ = 1u;
        port_puts("\n[ptrace] PEEKDATA pid=");
        put_dec_((u64)t->pid);
        port_puts(" addr=");
        put_hex_(addr);
        port_puts(" val=");
        put_hex_(v);
        port_puts("\n");
    }
    if (udst != 0ull) {
        if (lx_user_ok(udst, 8ull, C6OS_PROT_W) == 0) {
            return neg_((u64)LX_EFAULT);
        }
        *(u64 *)udst = v;
    }
    return v;
}

static u64 poke_word_(LxProc *t, u64 addr, u64 v)
{
    if (tgt_write_(t, addr, 8ull, &v) == 0) {
        return neg_((u64)LX_EIO);
    }
    return 0ull;
}

static u64 getregs_(LxProc *t, u64 udst)
{
    u64 g[LX_REGS_N];

    if (udst == 0ull) {
        return neg_((u64)LX_EFAULT);
    }
    if (lx_user_ok(udst, LX_REGS_BYTES, C6OS_PROT_W) == 0) {
        return neg_((u64)LX_EFAULT);
    }
    regs_of_(t, g);
    if (g_log_regs_ == 0u) {
        g_log_regs_ = 1u;
        port_puts("\n[ptrace] GETREGS pid=");
        put_dec_((u64)t->pid);
        port_puts(" rip=");
        put_hex_(g[G_RIP]);
        port_puts(" rsp=");
        put_hex_(g[G_RSP]);
        port_puts("\n");
    }
    return tgt_write_(lx_cur_proc(), udst, LX_REGS_BYTES, g) != 0 ?
           0ull : neg_((u64)LX_EFAULT);
}

/* GETREGSET：data 指向调试者地址空间里的 struct iovec{void *base; size_t len}。 */
static u64 getregset_(LxProc *t, u64 utype, u64 udata)
{
    u64 iov[2];
    u64 type = utype;
    u64 base;
    u64 len;

    if (udata == 0ull || lx_user_ok(udata, 16ull, C6OS_PROT_R | C6OS_PROT_W) == 0) {
        return neg_((u64)LX_EFAULT);
    }
    iov[0] = *(const u64 *)udata;               /* iov_base */
    iov[1] = *(const u64 *)(udata + 8ull);      /* iov_len  */
    base = iov[0];
    len = iov[1];
    if (base == 0ull || lx_user_ok(base, len, C6OS_PROT_W) == 0) {
        return neg_((u64)LX_EFAULT);
    }
    if (type == LX_NT_PRSTATUS) {
        u64 g[LX_REGS_N];
        u64 n = (len < LX_REGS_BYTES) ? len : LX_REGS_BYTES;

        regs_of_(t, g);
        if (g_log_regs_ == 0u) {
            g_log_regs_ = 1u;
            port_puts("\n[ptrace] GETREGSET pid=");
            put_dec_((u64)t->pid);
            port_puts(" rip=");
            put_hex_(g[G_RIP]);
            port_puts("\n");
        }
        if (tgt_write_(lx_cur_proc(), base, n, g) == 0) {
            return neg_((u64)LX_EFAULT);
        }
        *(u64 *)(udata + 8ull) = n;     /* Linux 会把 iov_len 改写成实际长度 */
        return 0ull;
    }
    if (type == LX_NT_FPREGSET) {
        u64 n = (len < 512ull) ? len : 512ull;

        /* FXSAVE 区的布局就是 Linux 的 user_fpregs_struct；进程切走时
         * switch_to_ 已经把这份状态存回 PCB 了。 */
        return tgt_write_(lx_cur_proc(), base, n, t->fx_state) != 0 ?
               0ull : neg_((u64)LX_EFAULT);
    }
    return neg_((u64)LX_EINVAL);
}

static u64 getsiginfo_(LxProc *t, u64 udst)
{
    u8 info[128];

    if (udst == 0ull) {
        return neg_((u64)LX_EFAULT);
    }
    if (lx_user_ok(udst, 128ull, C6OS_PROT_W) == 0) {
        return neg_((u64)LX_EFAULT);
    }
    for (u64 i = 0ull; i < 128ull; i++) {
        info[i] = 0u;
    }
    *(u32 *)(info + 0ull) = (u32)t->stopsig;    /* si_signo */
    *(i32 *)(info + 8ull) = (i32)LX_SI_USER;    /* si_code  */
    *(i32 *)(info + 12ull) = 0;                 /* si_errno */
    *(i32 *)(info + 16ull) = (i32)t->pid;       /* si_pid   */
    if (g_log_sig_ == 0u) {
        g_log_sig_ = 1u;
        port_puts("\n[ptrace] GETSIGINFO pid=");
        put_dec_((u64)t->pid);
        port_puts(" sig=");
        put_dec_((u64)t->stopsig);
        port_puts("\n");
    }
    return tgt_write_(lx_cur_proc(), udst, 128ull, info) != 0 ?
           0ull : neg_((u64)LX_EFAULT);
}

u64 lx_ptrace(u64 req, i64 pid, u64 addr, u64 data)
{
    LxProc *self = lx_cur_proc();
    LxProc *t;
    u32 rq = (u32)req;

    if (self == (LxProc *)0) {
        return neg_((u64)LX_EINVAL);
    }
    switch (rq) {
    case LX_PTRACE_TRACEME:
        /* "我允许父进程调我" —— crashpad 的 in-process handler 用它；
         * 之后父进程（或任何拿到调试权的进程）就是 tracer。 */
        self->tracer_pid = self->ppid;
        self->ptrace_stop = 0u;
        self->ptrace_seen = 0u;
        self->ptrace_snap = 0u;
        return 0ull;
    case LX_PTRACE_ATTACH:
        return do_attach_(self, pid, 1);
    case LX_PTRACE_SEIZE:
        {
            u64 r = do_attach_(self, pid, 0);

            if (r == 0ull) {
                t = tracee_(pid);
                if (t != (LxProc *)0) {
                    t->ptrace_opts = data;
                }
            }
            return r;
        }
    case LX_PTRACE_INTERRUPT:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (t->tracer_pid != self->pid) {
            return neg_((u64)LX_EPERM);
        }
        stop_tracee_(t, (u32)LX_SIGTRAP, 1);
        return 0ull;
    case LX_PTRACE_CONT:
    case LX_PTRACE_SYSCALL:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (t->tracer_pid != self->pid) {
            return neg_((u64)LX_EPERM);
        }
        resume_tracee_(t, (u32)(data & 0xffull));
        lx_proc_yield();                  /* 让被续的进程有机会接着跑 */
        return 0ull;
    case LX_PTRACE_DETACH:
    case LX_PTRACE_LISTEN:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (t->tracer_pid != self->pid) {
            return neg_((u64)LX_EPERM);
        }
        if (rq == LX_PTRACE_LISTEN) {
            t->ptrace_stop = 1u;          /* 继续"被看着"，但不跑 */
            t->ptrace_seen = 1u;
            t->state = LX_P_STOP;
            return 0ull;
        }
        resume_tracee_(t, (u32)(data & 0xffull));
        t->tracer_pid = 0u;               /* 解除调试关系 */
        t->ptrace_stop = 0u;
        t->ptrace_seen = 0u;
        t->ptrace_snap = 0u;
        t->stopsig = 0u;
        lx_proc_yield();
        port_puts("\n[ptrace] detach pid=");
        put_dec_((u64)t->pid);
        port_puts("\n");
        return 0ull;
    case LX_PTRACE_GETREGS:
        t = tracee_(pid);
        return (t == (LxProc *)0) ? neg_((u64)LX_ESRCH) : getregs_(t, data);
    case LX_PTRACE_GETREGSET:
        t = tracee_(pid);
        return (t == (LxProc *)0) ? neg_((u64)LX_ESRCH) : getregset_(t, addr, data);
    case LX_PTRACE_GETFPREGS:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (data == 0ull || lx_user_ok(data, 512ull, C6OS_PROT_W) == 0) {
            return neg_((u64)LX_EFAULT);
        }
        return tgt_write_(self, data, 512ull, t->fx_state) != 0 ?
               0ull : neg_((u64)LX_EFAULT);
    case LX_PTRACE_PEEKTEXT:
    case LX_PTRACE_PEEKDATA:
        t = tracee_(pid);
        return (t == (LxProc *)0) ? neg_((u64)LX_ESRCH) : peek_word_(t, addr, data);
    case LX_PTRACE_POKETEXT:
    case LX_PTRACE_POKEDATA:
        t = tracee_(pid);
        return (t == (LxProc *)0) ? neg_((u64)LX_ESRCH) : poke_word_(t, addr, data);
    case LX_PTRACE_GETSIGINFO:
        t = tracee_(pid);
        return (t == (LxProc *)0) ? neg_((u64)LX_ESRCH) : getsiginfo_(t, data);
    case LX_PTRACE_SETOPTIONS:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (t->tracer_pid != self->pid) {
            return neg_((u64)LX_EPERM);
        }
        t->ptrace_opts = data;            /* 只记录：ptrace event 不实现 */
        return 0ull;
    case LX_PTRACE_GETEVENTMSG:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        if (data != 0ull) {
            if (lx_user_ok(data, 8ull, C6OS_PROT_W) == 0) {
                return neg_((u64)LX_EFAULT);
            }
            *(u64 *)data = 0ull;
        }
        return 0ull;
    case LX_PTRACE_SETSIGINFO:
        return 0ull;
    case LX_PTRACE_KILL:
        t = tracee_(pid);
        if (t == (LxProc *)0) {
            return neg_((u64)LX_ESRCH);
        }
        (void)lx_proc_send((i64)t->pid, (u32)LX_SIGKILL);
        return 0ull;
    default:
        break;
    }
    port_puts("[ptrace] ENOSYS req=");
    put_dec_(req);
    port_puts("\n");
    return neg_((u64)LX_ENOSYS);
}

/* M60：SYSCALL 号在 linux_proc.h 里和 ptrace 一起声明（LX_SYS_ptrace）。 */
