#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "c6os/linux_vma.h"

extern void x86_timer_entry(void);
extern void port_linux_timer_init(void);

/* x86-64 特权级底座：GDT（含 DPL3 用户段）+ TSS + 系统调用门。
 *
 * 选择子布局刻意与 Linux 一致，便于 syscall/sysret 的 STAR 语义：
 *   0x08 内核代码 DPL0      0x10 内核数据 DPL0
 *   0x18 用户 32 位代码 DPL3（占位，不用）
 *   0x20 用户数据 DPL3      0x28 用户 64 位代码 DPL3     0x30 TSS
 *   STAR[47:32]=0x08（内核段），STAR[63:48]=0x18（用户基）
 */

typedef struct {
    u32 rsv0;
    u64 rsp0;
    u64 rsp1;
    u64 rsp2;
    u64 rsv1;
    u64 ist[7];
    u64 rsv2;
    u16 rsv3;
    u16 iomap;
} __attribute__((packed)) X86Tss;

typedef struct {
    u16 limit;
    u64 base;
} __attribute__((packed)) X86Gdtr;

static u64 g_gdt[8];
static X86Gdtr g_gdtr;
static X86Tss g_tss;
static u8 g_kstack[16384] __attribute__((aligned(16)));

/* user_entry.S 用：syscall 入口换栈、以及用户栈的暂存。 */
u64 x86_kern_stack = 0;
u64 x86_user_rsp = 0;

extern void x86_int80_entry(void);
extern void x86_syscall_entry(void);
extern void x86_idt_set(int n, void (*fn)(void), u8 dpl);
extern void *x86_exc_table[32];

static void dbg_hex(u64 v)
{
    const char *d = "0123456789abcdef";
    int i;

    for (i = 15; i >= 0; i--) {
        port_putc((int)d[(u8)((v >> (u8)(4 * i)) & 0xfull)]);
    }
}

static void dbg_dec(u64 v)
{
    char b[24];
    int i = 0;

    if (v == 0ull) {
        port_putc('0');
        return;
    }
    while (v != 0ull && i < 24) {
        b[i] = (char)('0' + (int)(v % 10ull));
        v /= 10ull;
        i++;
    }
    while (i > 0) {
        i--;
        port_putc(b[i]);
    }
}

/* 异常统一出口：栈上是 LxRegs 之后紧跟 vec/err/rip/cs/rflags/rsp/ss。
 * 返回 1 表示"用户态异常已转成信号，帧已改好，直接 iretq 回用户态"；
 * 0 表示没救了（内核态异常，或者用户态连 handler 都没有）—— 调用方停机。 */
int x86_exc_dump(LxRegs *r, u64 cr2)
{
    u64 *p = (u64 *)r + 15ull;

    /* #PF 分两类：
     *   present + 写（err bit0=1）→ COW 私有化（port_pf_resolve）
     *   not-present（bit0=0）    → 惰性匿名页首访 / 栈向下增长（lx_vma_fault）
     * 修好就原样 iretq 重试那条指令（不看 CPL：内核写用户页同样会缺页）。 */
    if (p[0] == 14ull && lx_cur_proc() != (LxProc *)0) {
        u32 e = (u32)p[1];

        if ((e & 1u) != 0u) {
            /* present + 写：先按内核自己的 COW 表修；修不了再试"文件映射页的
             * 零拷贝 COW"（共享只读缓存页 → 复制私有页，G6）。 */
            if (port_pf_resolve(cr2, e) != 0 ||
                lx_vma_cow(port_as_current(), cr2) != 0) {
#ifdef C6OS_PF_DEBUG
                if ((p[3] & 3ull) != 3ull) {
                    port_puts("[kpf] fixed err=");
                    dbg_hex(p[1]);
                    port_puts(" cr2=");
                    dbg_hex(cr2);
                    port_puts(" rip=");
                    dbg_hex(p[2]);
                    port_puts(" rsp=");
                    dbg_hex(p[5]);
                    port_puts(" cs=");
                    dbg_hex(p[3]);
                    port_puts(" rfl=");
                    dbg_hex(p[4]);
                    port_puts("\n");
                }
#endif
                lx_cur_proc()->exc_streak = 0u;   /* 修好了：连续计数清零 */
                return 1;
            }
            {
                /* 写缺页两边都没修好：把 VMA 记下来，否则只能看到一个
                 * 裸 cr2（G1 的 0x7eff... 就是这么来的）。 */
                static u32 cown;
                LxVma *cv = lx_vma_find(port_as_current(), cr2);

                if (cown < 8u) {
                    cown++;
                    port_puts("[cowf] cr2=");
                    dbg_hex(cr2);
                    if (cv == (LxVma *)0) {
                        port_puts(" vma=none\n");
                    } else {
                        port_puts(" vma=");
                        dbg_hex(cv->start);
                        port_puts("-");
                        dbg_hex(cv->end);
                        port_puts(" prot=");
                        dbg_hex((u64)cv->prot);
                        port_puts(" fl=");
                        port_puts((cv->flags & LX_VM_FILE) ? "F" : "-");
                        port_puts((cv->flags & LX_VM_SHARED) ? "S" : "-");
                        port_puts((cv->flags & LX_VM_ANON) ? "A" : "-");
                        port_puts((cv->flags & LX_VM_LAZY) ? "L" : "-");
                        port_puts("\n");
                    }
                }
            }
        } else if (lx_vma_fault(port_as_current(), cr2) != 0) {
#ifdef C6OS_PF_DEBUG
            if ((p[3] & 3ull) != 3ull) {
                port_puts("[kpf] vmfix err=");
                dbg_hex(p[1]);
                port_puts(" cr2=");
                dbg_hex(cr2);
                port_puts(" rip=");
                dbg_hex(p[2]);
                port_puts("\n");
            }
#endif
            lx_cur_proc()->exc_streak = 0u;
            return 1;
        }
    }
    /* L6：用户态踩到 #PF/#GP/#UD/#DE/#AC 时先看能不能变成信号投递出去。 */
    if (lx_cur_proc() != (LxProc *)0 && (p[3] & 3ull) == 3ull) {
        {
            /* 无法就地修复的异常：只打一行关键信息（vec/err/cr2/rip/进程/VMA），
             * 这是定位用户态崩溃的唯一现场。 */
            LxProc *cp = lx_cur_proc();
            LxVma *fv = (p[0] == 14ull) ?
                        lx_vma_find(port_as_current(), cr2) : (LxVma *)0;

            /* Linux 的 force_sigsegv 语义：处理不了的异常连续砸同一个进程
             * 3 次，说明信号 handler 自己也救不回来（Chrome 的 crash handler
             * 会无限重入）。到此为止，按默认动作杀掉，别刷屏也别耗死机器。 */
            if (cp->exc_streak >= 2u) {
                port_puts("\n[lx] 连续无法解析异常，强制 SIGSEGV pid=");
                dbg_dec((u64)cp->pid);
                port_puts(" vec=");
                dbg_dec(p[0]);
                port_puts(" cr2=");
                dbg_hex(cr2);
                port_puts(" rip=");
                dbg_hex(p[2]);
                port_puts("\n");
                lx_proc_exit_sig((u32)LX_SIGSEGV);
            }
            cp->exc_streak++;

            port_puts("\n[lx] exc vec=");
            dbg_dec(p[0]);
            port_puts(" err=");
            dbg_hex(p[1]);
            port_puts(" cr2=");
            dbg_hex(cr2);
            port_puts(" rip=");
            dbg_hex(p[2]);
            port_puts(" pid=");
            dbg_dec((u64)cp->pid);
            port_puts(" tgid=");
            dbg_dec((u64)cp->tgid);
            port_puts(" ppid=");
            dbg_dec((u64)cp->ppid);
            port_puts(" rsp=");
            dbg_hex(p[5]);
            port_puts(" rax=");
            dbg_hex(r->rax);
            port_puts(" exe=");
            port_puts(cp->exe);
            if (fv != (LxVma *)0) {
                port_puts(" vma=");
                dbg_hex(fv->start);
                port_puts("-");
                dbg_hex(fv->end);
                port_puts(" prot=");
                dbg_dec((u64)fv->prot);
                port_puts(" flags=");
                dbg_hex((u64)fv->flags);
            } else {
                port_puts(" vma=none");
            }
            port_puts(" as=");
            dbg_hex(cp->as);
            port_puts(" curas=");
            dbg_hex(port_as_current());
            /* cr2 附近的 VMA 链片段：确认 .bss 那一段到底在不在链上。 */
            {
                LxVma *w = lx_vma_first(port_as_current());
                u32 shown = 0u;

                port_puts("\n    vmas:");
                while (w != (LxVma *)0 && shown < 8u) {
                    if (w->end > 0xc000000ull) {
                        port_puts(" ");
                        dbg_hex(w->start);
                        port_puts("-");
                        dbg_hex(w->end);
                        port_puts("/");
                        dbg_dec((u64)w->prot);
                        port_puts("/");
                        dbg_hex((u64)w->flags);
                        shown++;
                    }
                    w = w->next;
                }
            }
            /* 崩溃 RIP 落在哪个 VMA：chromium 文本段是文件映射（prot 带 X、
             * flags 带 FILE），V8 的 code range 是匿名映射。这一行能直接
             * 区分"崩在二进制里"还是"崩在 JIT 代码里"。 */
            {
                LxVma *rv = lx_vma_find(port_as_current(), p[2]);

                if (rv != (LxVma *)0) {
                    port_puts(" ripvma=");
                    dbg_hex(rv->start);
                    port_puts("-");
                    dbg_hex(rv->end);
                    port_puts(" rprot=");
                    dbg_dec((u64)rv->prot);
                    port_puts(" rflags=");
                    dbg_hex((u64)rv->flags);
                } else {
                    port_puts(" ripvma=none");
                }
            }
            {
                u64 si;

                port_puts("\n    stack:");
                /* 用户 RSP 可能已经指向没映射的地址：先让 VMA 校验/补页，
                 * 不合法就别读，否则内核自己 #PF 把现场彻底毁掉。 */
                if (lx_user_ok(p[5], 80ull, C6OS_PROT_R) != 0) {
                    for (si = 0ull; si < 10ull; si++) {
                        port_puts(" ");
                        dbg_hex(*(const u64 *)(p[5] + si * 8ull));
                    }
                } else {
                    port_puts(" <unmapped>");
                }
            }
            /* G5 临时诊断：0x64a0fa0 是 PartitionAlloc 的 OOM 处理
             * （先把 size 存进 g_oom_size，再调 ImmediateCrash）。把那个
             * 全局读出来，就能确认这次崩溃到底是不是 OOM、以及请求多大。
             * 进程地址 = ELF vaddr 0xd29ea70 + PIE 基址 0x400000。 */
            if (p[2] == 0x68a0fbeull || p[2] == 0x68a0fbdull) {
                u64 ga = 0x1129ea70ull;

                port_puts(" free_frames=");
                dbg_dec(port_phys_free_count());
                port_puts("/");
                dbg_dec(port_phys_total_count());
                port_puts(" g_oom_vma=");
                dbg_hex((u64)lx_vma_find(port_as_current(), ga));
                if (lx_user_ok(ga, 8ull, C6OS_PROT_R) != 0) {
                    port_puts(" g_oom_size=");
                    dbg_hex(*(volatile u64 *)ga);
                } else {
                    port_puts(" g_oom_size=<unmapped>");
                }
            }
            /* 栈回溯线索：用户 RSP 往上扫 2KB，把落在 chromium 文本段
             * （PIE 基址 0 + 220MB）里的值打出来 —— 那些是返回地址/函数指针，
             * 拿 objdump 一查就知道崩在哪个函数、被谁调的。比单纯 10 个
             * 栈值有用得多，且不需要 ptrace。 */
            {
                u64 si;
                u64 hit = 0ull;

                port_puts("\n    code-ptr:");
                for (si = 0ull; si < 0x800ull; si += 8ull) {
                    u64 va = p[5] + si;
                    u64 cv;

                    if (lx_user_ok(va, 8ull, C6OS_PROT_R) == 0) {
                        continue;
                    }
                    cv = *(const u64 *)va;
                    if (cv >= 0x400000ull && cv < 0xd200000ull) {
                        port_puts(" +");
                        dbg_hex(si);
                        port_puts("=");
                        dbg_hex(cv);
                        hit++;
                        if (hit >= 12ull) {
                            break;
                        }
                    }
                }
                if (hit == 0ull) {
                    port_puts(" none");
                }
            }
            port_puts("\n");
        }
        if (lx_sig_deliver_exc(lx_cur_proc(), r, cr2, (u32)p[0]) != 0) {
            return 1;
        }
    }
    port_puts("\n!! CPU 异常 vec=");
    dbg_dec(p[0]);
    port_puts(" err=");
    dbg_hex(p[1]);
    port_puts("\n   cr2=");
    dbg_hex(cr2);
    port_puts(" cs=");
    dbg_hex(p[3]);
    port_puts(" rip=");
    dbg_hex(p[2]);
    port_puts(" rsp=");
    dbg_hex(p[5]);
    port_puts(" rflags=");
    dbg_hex(p[4]);
    port_puts("\n   retframe:");
    {
        u64 ri;
        for (ri = 5ull; ri < 10ull; ri++) {
            port_puts(" ");
            dbg_hex(p[ri]);
        }
    }
    port_puts("\n   rax=");
    dbg_hex(r->rax);
    port_puts(" rcx=");
    dbg_hex(r->rcx);
    port_puts(" rdx=");
    dbg_hex(r->rdx);
    port_puts(" rsi=");
    dbg_hex(r->rsi);
    port_puts(" rdi=");
    dbg_hex(r->rdi);
    port_puts("\n   rbx=");
    dbg_hex(r->rbx);
    port_puts(" rbp=");
    dbg_hex(r->rbp);
    port_puts(" r8=");
    dbg_hex(r->r8);
    port_puts(" r9=");
    dbg_hex(r->r9);
    port_puts("\n   r10=");
    dbg_hex(r->r10);
    port_puts(" r11=");
    dbg_hex(r->r11);
    port_puts(" r12=");
    dbg_hex(r->r12);
    port_puts(" r13=");
    dbg_hex(r->r13);
    port_puts("\n   r14=");
    dbg_hex(r->r14);
    port_puts(" r15=");
    dbg_hex(r->r15);
    port_puts("\n   栈:");
    {
        u64 i;
        for (i = 0; i < 10ull; i++) {
            port_puts(" ");
            dbg_hex(*(u64 *)(p[5] + i * 8ull));
        }
    }
    port_puts("\n");
    port_panic_halt();
    return 0;
}

static u64 tss_desc(u64 base, u32 limit)
{
    u64 d = 0ull;

    d |= (u64)(limit & 0xffffu);
    d |= ((base & 0xffffffull) << 16);
    d |= (0x89ull << 40);                                 /* 64 位可用 TSS */
    d |= ((u64)((limit >> 16) & 0xfu) << 48);
    d |= (((base >> 24) & 0xffull) << 56);
    return d;
}

static void wrmsr(u32 msr, u32 lo, u32 hi)
{
    __asm__ __volatile__("wrmsr" : : "a"(lo), "d"(hi), "c"(msr));
}

static void rdmsr32(u32 msr, u32 *lo, u32 *hi)
{
    __asm__ __volatile__("rdmsr" : "=a"(*lo), "=d"(*hi) : "c"(msr));
}

/* int 0x80 与 syscall 两条通道都汇到这里；语义在 linux/sys.c。 */
void x86_irq_late_init(void);

void x86_syscall_dispatch(LxRegs *r)
{
    /* 第一次系统调用时补一次中断状态：带数据盘启动的路径会把 PIC 掩码重置成
     * 0xFE（IRQ1 被掩掉），键盘从此收不到任何扫描码（见 D.23）。幂等、只在
     * 首个系统调用里做一次。 */
    static u32 late_done;

    if (late_done == 0u) {
        late_done = 1u;
        x86_irq_late_init();
    }
    lx_syscall(r);
}

void port_linux_arch_init(void)
{
    u64 base;
    u32 limit;
    u64 cr0;
    u64 cr4;

    /* 用户态 SSE：CPU 必须允许 FXSAVE/FXRSTOR。
     *   CR0.MP=1，清 EM/TS；CR4.OSFXSR|OSXMMEXCPT。
     * stage1.S 已经设过，但 boot.S 这条老入口没有 —— 在 C 里统一兜底一次，
     * 两个启动路径都不会漏。 */
    __asm__ __volatile__("movq %%cr0, %0" : "=r"(cr0));
    cr0 |= (1ull << 1) | (1ull << 16);      /* MP | WP */
    cr0 &= ~((1ull << 2) | (1ull << 3));    /* 清 EM/TS */
    __asm__ __volatile__("movq %0, %%cr0" : : "r"(cr0));
    __asm__ __volatile__("movq %%cr4, %0" : "=r"(cr4));
    cr4 |= (1ull << 9) | (1ull << 10);      /* OSFXSR | OSXMMEXCPT */
    __asm__ __volatile__("movq %0, %%cr4" : : "r"(cr4));
    {
        u32 mxcsr = 0x1f80u;

        __asm__ __volatile__("fninit");     /* 进用户态前 CPU 的 x87 状态清干净 */
        __asm__ __volatile__("ldmxcsr %0" : : "m"(mxcsr));
    }

    /* ---- GDT ---- */
    g_gdt[0] = 0ull;
    g_gdt[1] = 0x00af9a000000ffffull;    /* 0x08 内核代码 */
    g_gdt[2] = 0x00af92000000ffffull;    /* 0x10 内核数据 */
    g_gdt[3] = 0x00cffa000000ffffull;    /* 0x18 用户 32 位代码（占位） */
    g_gdt[4] = 0x00cff2000000ffffull;    /* 0x20 用户数据 DPL3 */
    g_gdt[5] = 0x00affa000000ffffull;    /* 0x28 用户 64 位代码 DPL3 */

    base = (u64)&g_tss;
    limit = (u32)sizeof(X86Tss) - 1u;
    g_tss.rsp0 = (u64)(&g_kstack[0]) + (u64)sizeof(g_kstack);
    g_tss.iomap = (u16)sizeof(X86Tss);
    g_gdt[6] = tss_desc(base, limit);
    g_gdt[7] = (base >> 32) & 0xffffffffull;   /* 64 位描述符 16 字节，高半必须在
                                                * GDT 限长内，否则 ltr 直接 #GP */

    g_gdtr.limit = (u16)(sizeof(g_gdt) - 1u);
    g_gdtr.base = (u64)&g_gdt[0];
    __asm__ __volatile__("lgdt %0" : : "m"(g_gdtr));
    __asm__ __volatile__("ltr %0" : : "r"((u16)0x30u));

    /* ---- 系统调用门：int 0x80（兼容/调试）与 syscall（Linux 主通道）---- */
    {
        int i;

        for (i = 0; i < 32; i++) {
            /* #BP(int3) 和 #OF 是用户态可执行的软件异常：DPL 必须为 3，
             * 否则 CPL3 执行 int3 会先撞 #GP（error 0x1a），Chrome 的
             * ImmediateCrash/int3 sled 就会被误报成 #GP。 */
            u8 dpl = (i == 3 || i == 4) ? 3u : 0u;

            x86_idt_set(i, (void (*)(void))x86_exc_table[i], dpl);
        }
    }
    x86_idt_set(0x80, x86_int80_entry, 3u);

    x86_kern_stack = (u64)(&g_kstack[0]) + (u64)sizeof(g_kstack);
    {
        u32 lo = 0u;
        u32 hi = 0u;
        u64 ent = (u64)&x86_syscall_entry;

        rdmsr32(0xc0000080u, &lo, &hi);
        lo |= 1u;                                  /* EFER.SCE */
        wrmsr(0xc0000080u, lo, hi);

        /* STAR：bits 47:32 = syscall 后的内核 CS，bits 63:48 = 用户 CS 基。
         * 以前把内核 CS 写成了 lo 的 0x00080000（那是 bits 19，长模式不认），
         * 于是 STAR[47:32]=0：每次 syscall 内核都跑在 CS=0 下。平时看不出来
         * （64 位段的基址为 0），但只要在 syscall 上下文里再出错、要 iretq 回
         * CS=0，就 #GP(0)，随后连锁三重故障。G4 的 `iretq` #GP、以及 Chrome
         * 信号帧写入时的崩溃都由此而来。 */
        wrmsr(0xc0000081u, 0x00080000u, 0x00180008u);   /* STAR */
        wrmsr(0xc0000082u, (u32)(ent & 0xffffffffull), (u32)(ent >> 32));  /* LSTAR */
        wrmsr(0xc0000084u, 0x600u, 0u);                 /* SFMASK: 清 IF|DF */
    }
    port_linux_timer_init();                            /* L8：抢占的定时源 */
}

static void outb_(u16 port, u8 v)
{
    __asm__ __volatile__("outb %0, %1" : : "a"(v), "Nd"(port));
}

/* L8 抢占：PIC 重映射到 0x20，只开 IRQ0；PIT 约 200Hz。
 * 中断门是 0x8E（进内核自动清 IF），所以内核里永远不会被打断 —— 抢占只发生在
 * ring3，这正是 IRQ_USER 的语义。 */
void port_linux_timer_init(void)
{
    u32 div = 1193182u / 200u;

    outb_(0x20u, 0x11u);               /* ICW1：需要 ICW4 */
    outb_(0xA0u, 0x11u);
    outb_(0x21u, 0x20u);               /* ICW2：主片 → 0x20 */
    outb_(0xA1u, 0x28u);               /*       从片 → 0x28 */
    outb_(0x21u, 0x04u);               /* ICW3：从片挂在主片 IRQ2 */
    outb_(0xA1u, 0x02u);
    outb_(0x21u, 0x01u);               /* ICW4：8086 模式 */
    outb_(0xA1u, 0x01u);
    outb_(0x21u, 0xFEu);               /* 只放开 IRQ0（定时器） */
    outb_(0xA1u, 0xFFu);

    outb_(0x43u, 0x36u);               /* 通道 0，先低后高，模式 3 */
    outb_(0x40u, (u8)(div & 0xFFu));
    outb_(0x40u, (u8)((div >> 8) & 0xFFu));

    x86_idt_set(0x20, x86_timer_entry, 0u);
}

/* 定时器中断：先 EOI（否则再也收不到 tick），再给调度器一次机会。
 * 这里可能切到别的进程；切回来以后继续返回，rax..r15 原样弹回用户态。 */
static u32 g_dbg_ticks;

void x86_timer_dispatch(LxRegs *r)
{
    (void)r;
    outb_(0x20u, 0x20u);
    {
        extern void x86_kbd_poll(void);
        x86_kbd_poll();
    }
    lx_sched_preempt();
}

/* L5：切进程时同时换 syscall 入口用的内核栈和 TSS.RSP0（int 0x80 用后者）。 */
void port_user_set_kstack(u64 top)
{
    x86_kern_stack = top;
    g_tss.rsp0 = top;
}

void port_user_set_fsbase(u64 va)
{
    wrmsr(0xc0000100u, (u32)(va & 0xffffffffull), (u32)(va >> 32));
}

u64 port_user_get_fsbase(void)
{
    u32 lo = 0u;
    u32 hi = 0u;

    rdmsr32(0xc0000100u, &lo, &hi);
    return ((u64)hi << 32) | (u64)lo;
}

/* ---- 用户态 FPU/SSE 上下文 -------------------------------------------------
 * FXSAVE 区 512 字节，必须 16 字节对齐。内核本身用 -mno-sse 编译，不碰 XMM，
 * 所以切换时保存的一定是"用户最后一条 SSE 指令"的状态。 */
void port_fpu_save(void *area)
{
    __asm__ __volatile__("fxsave (%0)" : : "r"(area) : "memory");
}

void port_fpu_restore(const void *area)
{
    __asm__ __volatile__("fxrstor (%0)" : : "r"(area) : "memory");
}

/* 默认状态：x87 清空、MXCSR 复位（0x1F80），并立刻落一份快照。
 * 暂存区放静态 16 字节对齐 BSS：FXSAVE/FXRSTOR 对未对齐地址会 #GP，
 * 不能依赖内核栈局部变量的动态对齐。 */
static u8 g_fpu_tmp[512] __attribute__((aligned(16)));

void port_fpu_init(void *area)
{
    u8 *tmp = g_fpu_tmp;
    u32 mxcsr = 0x1f80u;

    /* 调用点可能正在某个进程的 syscall 里（fork 分配新槽位），不能把当前
     * CPU 的 XMM/x87 冲掉：先存现场，构造好默认快照，再原样恢复。 */
    port_fpu_save(tmp);
    __asm__ __volatile__("fninit");
    __asm__ __volatile__("ldmxcsr %0" : : "m"(mxcsr));
    port_fpu_save(area);
    port_fpu_restore(tmp);
}
