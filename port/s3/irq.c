#include "c6os/types.h"
#include "c6os/tick.h"
#include "c6os/port.h"
#include "memmap.h"

extern void os_sched_tick(void);
extern void s3_wdt_kick(void);
extern void s3_mark(u32 idx, u32 v);
extern void *port_cur_ctx(void);
extern void port_set_cur_ctx(void *ctx);
extern void port_irq_fill(u32 frame_sp);
extern void *os_sched_preempt_ctx(void);

static void (*g_hook)(void);
static u32 g_isr_cc;

u32 s3_irq_cc(void)
{
    return g_isr_cc;
}

u32 s3_ccount_now(void)
{
    u32 cc = 0;

    __asm__ __volatile__("rsr %0, ccount" : "=r"(cc));
    return cc;
}

/* §2347 中断里要调的"晚绑定"函数指针（IRAM 侧只做一次间接调用）。 */
extern void (*g_isr_poll_late)(void);
/* §NEW call0→windowed 桥（port/s3/win_bridge.S）。g_isr_poll_late 指向的
 * `s3_wifi_isr_poll` 是 windowed 编译（开场 `entry a1,48`），而本文件用
 * `-mabi=call0` 编译，直接 `g_isr_poll_late()` 会被编成 `callx0`
 * （CALLINC=0、窗口不旋转）⇒ 被调者的 `entry` 在中断上下文(EXCM=1)里抛异常
 * ⇒ double exception ⇒ `_vec_default` ⇒ rst:0xc 软复位循环。 */
extern void s3_win_call_isr_poll(void (*fn)(void));
/* §NEW ISR→任务上下文的"库 ISR 轮询待办"位：ISR 只写它（纯内存 store，
 * 不跨 ABI、不碰窗口），由任务上下文里已有的泵消费并真正调用
 * `s3_wifi_isr_poll()`（见 port/s3/wifi_glue.c 的 s3_delay_advance /
 * s3_real_wait_ms）。 */
volatile u32 g_isr_poll_pend;

void s3_irq_set_hook(void (*fn)(void))
{
    g_hook = fn;
}

#ifndef S3_IRQ_HZ
#define S3_IRQ_HZ 100u
#endif
#ifndef S3_XTAL_HZ
#define S3_XTAL_HZ 40000000u
#endif

static u32 g_jlast;
static u32 g_jmin = 0xFFFFFFFFu;
static u32 g_jmax;
static u32 g_jsum;
static u32 g_jn;
static u32 g_jhist[16];

static void jitter_sample(u32 cc)
{
    if (g_jlast != 0u) {
        u32 d = cc - g_jlast;
        u32 dev = (d > 400000u) ? (d - 400000u) : (400000u - d);
        u32 b = dev / 2000u;

        if (b > 15u) {
            b = 15u;
        }
        g_jhist[b] = g_jhist[b] + 1u;
        if (d < g_jmin) {
            g_jmin = d;
        }
        if (d > g_jmax) {
            g_jmax = d;
        }
        g_jsum = g_jsum + d;
        g_jn = g_jn + 1u;
    }
    g_jlast = cc;
}

u32 os_jitter_min(void) { return g_jmin; }
u32 os_jitter_max(void) { return g_jmax; }
u32 os_jitter_count(void) { return g_jn; }
u32 os_jitter_avg(void) {
    return g_jn != 0u ? g_jsum / g_jn : 0u;
}
u32 os_jitter_p99(void)
{
    u32 i = 0;
    u32 acc = 0;
    u32 need = (g_jn * 99u) / 100u;

    while (i < 16u) {
        acc = acc + g_jhist[i];
        if (acc >= need) {
            return i * 2000u;
        }
        i++;
    }
    return 15u * 2000u;
}

volatile u32 g_sw_try;
volatile u32 g_sw_bad;   /* §2312 因帧链不完整而跳过抢占的次数 */
volatile u32 g_sw_done;

static void s3_timer_rearm(void)
{
    u32 cc = 0;

    __asm__ __volatile__("rsr %0, ccount" : "=r"(cc));
    cc = cc + (S3_XTAL_HZ / S3_IRQ_HZ);
    /* §1079：写 CCOMPARE 之后必须 rsync，否则比较值可能不生效（真板实测
     * ccount 已越过 ccompare0 却没有触发定时器中断）。 */
    __asm__ __volatile__("wsr %0, ccompare0; rsync" : : "r"(cc));
}

void s3_irq_init(void)
{
    u32 mask = (1u << 6);   /* XCHAL_TIMER0_INTERRUPT = 6, level 1 */
    u32 old = 0;
    s3_timer_rearm();
    __asm__ __volatile__("rsr %0, intenable" : "=r"(old));
    /* ★★★★ §1090：**只保留定时器中断，清掉 WiFi 的 bit0/bit1**。
     *
     * §1089 查明：库的 `_set_isr` 只记录函数指针、从不装进硬件向量表，
     * 而 `intenable` 在 ROM 阶段就已经带着 `0x42`（bit1 + bit6）。
     * 我们的 `__xt_vectors` 接管向量表后，`_vec_lvl2..6` →
     * `_vec_lvl_common` 是"闪背光 N 下后 `j 4b` 停住"的调试处理器 ——
     * 所以只要 WiFi 的那个中断一触发，整个系统就被故意停在那里
     * （真板 halt 读到 `PS=0x60225` = INTLEVEL=5，正是 `_vec_lvl5`）。
     *
     * 既然库的 ISR 现在根本进不去，那这些中断开着只会打死系统。
     * 先全部关掉；等真正把 `_set_isr` 接进向量表之后再逐个打开。 */
    old = old & ~3u;
    __asm__ __volatile__("wsr %0, intenable; rsync" : : "r"(old | mask));
#ifndef S3_IRQ_HOLD_OFF
    /* 排查用开关：定义 S3_IRQ_HOLD_OFF 时先不开中断（验证非中断路径） */
    __asm__ __volatile__("rsil a2, 0" : : : "a2");
#endif
}

static void trap_hex(u32 v)
{
    static const char h[] = "0123456789abcdef";
    int i = 28;

    while (i >= 0) {
        port_putc((int)h[(v >> i) & 0xFu]);
        i = i - 4;
    }
}

/* WiFi 闭源库通过我们的 osi_funcs 表回调；表里每个函数的调用次数记在
 * g_osi_calls[]。崩溃时在串口把它打出来，就知道库走到哪一步了。
 * 用 weak 引用，非 WiFi 构建时地址为 0，自动跳过。 */
extern volatile unsigned int g_osi_calls[128] __attribute__((weak));

void s3_trap(u32 frame_sp)
{
    u32 *f = (u32 *)frame_sp;
    u32 cause = 0;
    u32 pc = 0;
    u32 ps = 0;

    __asm__ __volatile__("rsr %0, exccause" : "=r"(cause));
    /* 直接读 EPC1（异常时它保存出错 PC），比从帧里取更可靠 */
    __asm__ __volatile__("rsr %0, epc1" : "=r"(pc));
    __asm__ __volatile__("rsr %0, ps" : "=r"(ps));
    (void)f;
    s3_mark(7u, 0xDEAD0000u | (cause & 0xFFFFu));
    /* §308：**打印之前**先把第一次异常的现场落进 RTC 0x50000140。
     * 因为我们的打印路径（port_puts / trap_hex）自己在 EXCM=1 的上下文里
     * 也可能触发窗口异常，导致"看到的 pc=0x40048c6e"其实是打印过程里
     * 二次异常的现场（§306 实测 PS=0x00060f10，INTLEVEL=15、EXCM=1）。 */
    {
        volatile u32 *t = (volatile u32 *)0x50000140u;
        u32 va = 0;
        __asm__ __volatile__("rsr %0, excvaddr" : "=r"(va));
        /* §472 ★★ 只写一次 —— 否则记下的仍然是二次异常的现场。
         *
         * 上面 §308 描述的现象，这轮把机制确认了：
         * 崩在 `0x40048c6e`，那条指令是 **`retw.n`**，而当时
         * `ps = 0x00060010` ⇒ **EXCM=1**。`retw` 在 EXCM=1 时是非法指令
         * （EXCCAUSE 0），于是打印路径（`port_puts`/`trap_hex` 都走
         * windowed 函数、结尾 `retw`）自己再炸一次，把这里刚写好的
         * **第一次**现场覆盖成二次异常的现场 —— 等于白记。
         *
         * 加 `t[11]` 魔数做闸门：只有第一次进来才写。
         * 对应地 `port/s3/start.S` 在启动时清掉这个魔数
         * （RTC 内存复位后不清零，不清就会一直挡着新记录）。 */
        if (t[11] != 0x54524150u) {             /* "TRAP" */
            t[0] = cause;
            t[1] = va;
            t[2] = pc;
            t[3] = ps;
            t[4] = frame_sp;
            t[5] = f[0];
            t[6] = f[1];
            t[7] = f[15];
            t[8] = f[16];
            t[9] = f[17];
            t[10] = f[18];
            /* §485：把**故障点的通用寄存器**也记下来。
             * 帧布局（irq.S `12:` 段）：0=a0 4=a2 8=a3 12=a4 16=a5 20=a6
             * 24=a7 28=a8 32=a9 36=a10 40=a11 44=a12 48=a13 52=a14 56=a15。
             * §484 的现场是 `0x42057083 l32i a6,a6,0x154` 且 EXCVADDR=0x154，
             * 唯一可疑的是 a3（= &g_phyFuns）到底有没有被换掉 —— 只有把 a3/a6
             * 都记下来才能分清"a3 被窗口机制搞丢"还是"g_phyFuns 真是 0"。 */
            t[12] = f[2];       /* a3 */
            t[13] = f[5];       /* a6 */
            t[14] = f[4];       /* a5 */
            t[15] = f[9];       /* a10 */
            t[11] = 0x54524150u;
            /* §486：再把**整份 16 个通用寄存器**落到 0x500001A0（0x40 字节）。
             * 只看 a0/a3/a6/a10 几个已经不够了 —— 要判"到底哪个寄存器成了
             * 跳转目标"必须全看。这段区域没人用（start.S 只清 0x50000200 起）。 */
            {
                volatile u32 *r = (volatile u32 *)0x500001A0u;
                u32 i = 0;

                while (i < 16u) { r[i] = f[i]; i++; }
            }
        }
    }

    port_puts("*** TRAP sp=");
    trap_hex(frame_sp);
    port_puts(" cause=");
    trap_hex(cause);
    port_puts(" pc=");
    trap_hex(pc);
    port_puts(" ps=");
    trap_hex(ps);
    {
        u32 va = 0;
        __asm__ __volatile__("rsr %0, excvaddr" : "=r"(va));
        port_puts(" vaddr=");
        trap_hex(va);
        /* 注意：这里原来是 " ws="，但 (ps>>16)&0xF 打的是 **PS.CALLINC**，
         * 不是 WINDOWSTART（而且 rsr ps 拿到的是异常处理器的 PS，EXCM=1、
         * CALLINC 恒为 0），之前把这个 0 当成"WINDOWSTART 被清零"误判过。
         * 真正要看窗口状态请用 JTAG 读 WINDOWSTART。 */
        port_puts(" callinc=");
        trap_hex((ps >> 16) & 0x3u);
        port_puts(" a0=");
        trap_hex(((u32 *)frame_sp)[0]);
        /* §3413：异常落在**窗口化库函数**（如 memcpy）内部时，该函数入口的
         * `entry a1,32` 已经把本窗口的寄存器落到栈帧上，布局与 §485 记的
         * `12:` 帧一致：**[0]=a0 [1]=a2 [2]=a3 [3]=a4 [4]=a5 …**（a1 是帧
         * 指针本身，不落帧）。所以下面两格其实是 **a3 与 a4**：
         *   · post-auth 崩点 `memcpy+0xA`（`l8ui a10,a9,0`，a9=src+i）
         *     ⇒ [2]=src、[3]=n；
         *   · 实测 [2]=3fcd87c4（= profile+8）、[3]=ffffffff（ssid_len=-1）
         *     ⇒ 一次就能读出"负长度 + src 指针"两个入参，不必再猜。
         * 标签沿用 `a2=`/`a3=` 是为了不改变本轮已验收镜像的字节（槽位语义
         * 以本注释为准：第 2 格=a3、第 3 格=a4）。 */
        port_puts(" a2=");
        trap_hex(((u32 *)frame_sp)[2]);
        port_puts(" a3=");
        trap_hex(((u32 *)frame_sp)[3]);
    }
    if (&g_osi_calls[0] != 0) {
        u32 i = 0;
        port_puts("\n  osi:");
        while (i < 128u) {
            if (g_osi_calls[i] != 0u) {
                port_puts(" "); trap_hex(i); port_puts("="); trap_hex(g_osi_calls[i]);
            }
            i++;
        }
    }
    port_puts("\n");
    /* 串口不可靠时用 LCD 背光(GPIO13)把异常码闪出来：
     *   先长亮 1 下（表示"进陷阱了"），然后慢慢闪 (cause + 1) 下。 */
    {
        u32 i = 0;
        u32 n = (cause & 0xFu) + 1u;

        *(volatile u32 *)(0x60009000u + 0x04u + 4u * 13u) =
            (*(volatile u32 *)(0x60009000u + 0x04u + 4u * 13u) & ~(7u << 12)) | (1u << 12);
        *(volatile u32 *)(0x60004000u + 0x554u + 4u * 13u) = 0x100u;
        *(volatile u32 *)(0x60004000u + 0x24u) = 1u << 13;

        *(volatile u32 *)(0x60004000u + 0x08u) = 1u << 13;      /* 长亮 */
        for (i = 0; i < 4000000u; i++) { }
        *(volatile u32 *)(0x60004000u + 0x0Cu) = 1u << 13;
        for (i = 0; i < 2000000u; i++) { }

        while (1) {
            i = 0;
            while (i < n) {
                *(volatile u32 *)(0x60004000u + 0x08u) = 1u << 13;
                { u32 k = 0; while (k < 1500000u) { k++; } }
                *(volatile u32 *)(0x60004000u + 0x0Cu) = 1u << 13;
                { u32 k = 0; while (k < 1500000u) { k++; } }
                i++;
            }
            { u32 k = 0; while (k < 8000000u) { k++; } }
        }
    }
    port_panic_halt();
}

/* 诊断：ISR 分段计数（RTC 0x50000710 + 4*i，每 256 次写一次）。
 * 1=port_cur_ctx 非零 2=port_irq_fill 返回 3=port_cur_ctx 为零
 * 4=port_isr_enter 返回 5=os_sched_tick 返回 */
static void s3_isr_mark(u32 i)
{
    static u32 m[8];
    volatile u32 *r = (volatile u32 *)0x50000710u;

    if (i < 8u) {
        m[i] = m[i] + 1u;
        if ((m[i] & 0xFFu) == 0u) { r[i] = m[i]; }
    }
}

extern void os_wdt_start(u32 secs);
extern void os_wdt_feed(void);

extern volatile u32 g_s3_diag[20];   /* §699: 定义在 wifi_glue.c */

/* §705: WiFi level-1 中断在 ISR 里只置这个标志；真正的窗口化库 ISR 由
 * 任务上下文（s3_wifi_scan 轮询循环）调用，避免在任意 WINDOWBASE 上 call8。 */
volatile u32 g_wifi_isr_pending = 0u;
/* §§1335：ISR 侧超时扫描（纯内存读写，不调其他函数）。 */
__attribute__((section(".flash.text")))
void s3_isr_timeout_scan(void)
{
    typedef struct { unsigned int id; unsigned int deadline; } OsTimeout;
    extern u64 g_c6os_ticks;
    extern u32 g_to_count;
    extern OsTimeout g_to[];
    extern unsigned char g_tasks[];
    u32 now = (u32)g_c6os_ticks;
    u32 n = g_to_count;

    while (n != 0u) {
        u32 dl = g_to[0].deadline;
        u32 id;
        u32 i2;
        if ((int)(dl - now) >= 0) { break; }
        id = g_to[0].id;
        for (i2 = 1u; i2 < n; i2++) { g_to[i2 - 1u] = g_to[i2]; }
        n = n - 1u;
        g_to_count = n;
        if (id < 32u) {
            /* §3200（本轮 A6）★★★★ **偏移一直是错的，这次按实测布局改正**。
             *
             * 真板/链接期证据：`g_tasks` 符号大小 0x600，`C6OS_MAX_TASKS=16`
             * ⇒ **stride = 0x60**（旧代码按 0x70 索引，从第 1 个槽之后全错位）。
             * `include/c6os/task.h` 的字段偏移（.c6 编译器实测一致）：
             *   +0  ctx        +4  entry      +8  arg        +12 id
             *   +16 magic      +20 stack_size +24 slice      +28 delay_left
             *   +32 prio       +33 base_prio  +34 **state**  +35 core
             *   +36 wait_kind  +40 wait_obj   +44 **wait_result**
             * 旧代码写 `task[44]`（那是 wait_result）判 `==4`，永远不成立；
             * 又把 wait_result 写到 +52（suspend_cnt）——超时条目已经从
             * g_to 摘掉，任务却永远不会被唤醒 ⇒ 死锁。
             * 现在：state@+34、wait_result@+44、delay_left@+28。
             *
             * §§3200b ★★★★★ **还有第二个更致命的错：按 id 当槽号索引。**
             * `g_tasks` 是**槽数组**，而 id 从 1 开始分配；旧代码
             * `g_tasks + id * stride` 于是永远指到"槽 id"（比正确槽多一格），
             * 只是以前 `task[44]==4` 永不成立，这段写操作从来没执行过，
             * 错位也就没暴露。本轮把偏移改对之后它**真的会写**，
             * 结果把别的任务槽的 state/wait_result 改掉
             * （真板：改完立刻在 `[ppq6] #5` 打印途中双异常 → 65 次
             *  RTC_SW_CPU_RST，护栏 RTC 全 0、不是栈溢出）。
             * 修正：先按 magic+id 找到**正确槽**，找不到就不碰。
             * 16 个槽的线性比较在这个扫描里可以接受（本来就有循环）。 */
            volatile unsigned char *task = 0;
            u32 slot = 0u;

            while (slot < 16u) {
                volatile unsigned char *t = g_tasks + slot * 0x60u;

                if (*(volatile unsigned int *)(void *)(t + 16u) == 0xC6A50001u &&
                    *(volatile unsigned int *)(void *)(t + 12u) == id) {
                    task = t;
                    break;
                }
                slot++;
            }
            if (task != 0 && task[34] == 4u) {
                *(volatile unsigned int *)(void *)(task + 44u) = 0xFFFFFFFEu; /* wait_result = -2 */
                *(volatile unsigned int *)(void *)(task + 28u) = 0u;          /* delay_left = 0 */
                task[34] = 1u;                                                /* state = READY */
            }
        }
    }
}

#if !defined(S3_NO_PREEMPT)
/* §2371 ★★★★★ 抢占切换的**函数体搬到 flash**，给 IRAM 腾地方。
 * 可行性已被证明：同一个 ISR 里已经在调 `.flash.text` 的 s3_wifi_isr_poll
 * （真板 g_s3_diag[8]=132 证明每次中断都真的调到了）。
 * 打开抢占时 IRAM 只差 48 字节，这一搬就够。 */
__attribute__((section(".flash.text"), noinline))
void *s3_timer_preempt_flash(void)
    {
        void *cur = port_cur_ctx();
        void *next = 0;

        if (cur == 0) {
            return 0;
        }
        /* §2302 ★★★★★ **切走之前先把整圈窗口 spill 到各自栈帧。**
         *
         * §235 当初禁抢占就是因为"中断里切走会毁掉祖先窗口"。而 §2237
         * 已经把整圈 spill（S3_SPILL_ALL）修好并稳定用在了显式切换路径上，
         * 只是这条中断路径从来没做过。
         * 这里补上：spill 之后寄存器文件里不再有"只属于被打断任务"的活窗口，
         * 换个任务去轮转窗口文件也不会踩掉它们的祖先。
         * 必须在**读 cur/next 之后、真正 port_set_cur_ctx 之前**做。 */
        next = os_sched_preempt_ctx();
        g_sw_try = g_sw_try + 1u;
        if (next == 0 || next == cur) {
            return 0;
        }
        /* §2312 ★★★★★ **链不完整就跳过这一 tick 的抢占（不崩）。**
         *
         * 整圈 spill 依赖一条在当前栈上完整可走的 `[sp-12]` 帧链
         *（窗口溢出处理器每条都要 `l32e a0,a1,-12`）。
         * 而 c6OS 的 `_vec_level1` 是手工 `addi a1,a1,-128` 开帧，
         * 只写了"被中断的 sp"这一格，再往上没有链 ⇒ 从某些深度 spill 必然踩空
         *（真板 `EPC1=0xfffffff4`）。
         *
         * 协作式路径的 `S3_BODY_SPILL` 就是这么处理的：先 `s3_chain_valid()`
         * 验 2 跳，链断了**就不切**。这里照做 —— 宁可这一 tick 不抢占，
         * 也不能把板子搞死。链有效时抢占照常发生。 */
        { extern int s3_chain_valid(void); if (s3_chain_valid() == 0) { g_sw_bad = g_sw_bad + 1u; return 0; } }
        g_sw_done = g_sw_done + 1u;
        port_set_cur_ctx(next);
        return next;
    }
#endif

void *s3_timer_irq(u32 frame_sp)
{
    u32 cc = 0;
    g_s3_diag[9]++;
    /* §1076：实时钟推进与 T0 重装都放 flash 里（IRAM 只差几十字节）。 */
    /* ★★★ §1082：tick 尾部**完全内联**，不调用任何函数。
     *
     * §1081 真板实测：从 ISR 里 call8 到 windowed C 函数（s3_tick_isr_tail），
     * 在它 `entry` 上抛 cause=0 IllegalInstruction（EPC1 = 函数入口）。
     * 改用汇编非窗口函数也不行（C 侧仍生成 call8）。
     * ⇒ 唯一稳妥的写法就是在这里内联，彻底不产生任何调用/窗口轮转。
     *
     * 做两件事：递增 S3_TICK_PEND(0x50001580)；重装 TIMG0 T0 报警。 */
    {
        /* ★★★ §1082：tick 尾部只做一件事 —— 递增 S3_TICK_PEND。
         *
         * §1081 真板实测：从 ISR 里 call8 到 windowed C 函数会在它 `entry`
         * 上抛 cause=0 IllegalInstruction（EPC1 = 函数入口）⇒ 必须内联。
         *
         * 为什么不需要重装 TIMG0：真正触发本 ISR 的是 **ccompare0**
         * （§1080 实测 _vec_level1 / s3_timer_irq 都在反复命中），
         * 而 `s3_timer_rearm()` 每次都会把 ccompare0 重新推到 ccount+N，
         * 定时器自己就续上了。TIMG0 在这个链路上根本不参与。
         * 只留这一行 store，IRAM 才放得下。 */
        *(volatile u32 *)0x50001580u = *(volatile u32 *)0x50001580u + 1u;
    }
    /* §370：**自愈看门狗**。板子一旦"CPU 死转 + USB 从总线上消失"，就只能
     * 人工断电重插（这轮就吃了一次）。这里在定时器中断里挂上 RTC 看门狗：
     * 中断还在跑就每 10ms 喂一次；一旦真的卡死（中断停了/死循环），8 秒后
     * 整片复位，串口重新枚举 —— 而 RTC 慢存不清，死之前的信标还能读出来。 */
#ifdef S3_AUTO_WDT
    {
        static u32 wdt_armed;
        if (wdt_armed == 0u) { wdt_armed = 1u; os_wdt_start(8u); }
        os_wdt_feed();
    }
#endif

    /* §633: 记录 Xtensa INTERRUPT SR —— 哪个 CPU 中断在挂起（WiFi=bit?）*/
    {
        u32 ipend = 0;
        volatile u32 *pd = (volatile u32 *)0x50000A00u;
        __asm__ __volatile__("rsr %0, interrupt" : "=r"(ipend));
        pd[1] = pd[1] + 1u;   /* §1638 删 pd[0]=ipend（腾 4 字节 IRAM） */
        /* §642: 把 WiFi MAC/PWR 的 level-1 中断分派给库注册的 ISR。
         * 库用 src=0/2 → intr=0，ints_on(mask=1)，所以看 bit0。
         * 只在 MAC 事件位有效时调，避免定时器中断误入。 */
        if (ipend & 3u) {   /* §1637 同时看 MAC(bit0) 与 PWR(bit1) */
            u32 ie = 0;
            g_s3_diag[10]++;   /* §699: WiFi 中断挂起次数 */
            /* §705: 不能在 call0 的 ISR 里直接 call8 进 windowed 库 ISR ——
             * 中断可能在任意 WINDOWBASE 上打断，call8 旋转窗口后 retw 与
             * 调用者的 CALLINC 不配套，真板实测 a0 被写成垃圾、掉进
             * _vec_default。只在这里置位，由任务上下文（s3_wifi_scan 轮询
             * 循环）调用 s3_wifi_isr_dispatch()。
             * §708: 但 MAC 中断是电平触发的 —— 不 ack 就会在 rte 之后立刻
             * 再次进入，真板实测 ~42M 次 ISR、任务永远拿不到 CPU（epc1 卡在
             * port_idle）。这里先屏蔽 intenable 的 WiFi 位止住风暴；等任务
             * 上下文跑完 wDev_ProcessFiq（它会清 MAC/PWR 事件寄存器）后再
             * 由 s3_wifi_scan 重新使能。 */
            __asm__ __volatile__("rsr %0, intenable" : "=r"(ie));
            ie &= ~3u;   /* §1637 两个都屏蔽，避免电平中断风暴 */
            __asm__ __volatile__("wsr %0, intenable; rsync" : : "r"(ie));
            g_wifi_isr_pending = 1u;
            pd[2] = pd[2] + 1u;
#ifdef S3_ISR_DISPATCH_WIFI
            /* §1630 ★★★★★ **直接派发**给库的 ISR。
             * 之前只在 ISR 里屏蔽中断并置 `g_wifi_isr_pending`，等任务上下文
             * 去调 `s3_wifi_isr_dispatch()`；但扫描是**同步等待 scan-done**
             * 的，而扫描期间任务上下文正卡在那个等待里 ⇒ **死锁**
             * （真板：`Start wifi scan` 之后再无任何输出）。
             * 我们的 `_vec_level1` 本来就在调 windowed C（`s3_timer_irq` 自己
             * 就是），所以从这里 call8 进库 ISR 与已有调用链同级。 */
            {
                extern void s3_wifi_isr_dispatch(void);
                s3_wifi_isr_dispatch();
            }
#endif
        }
    }
    /* 记下被打断的主流程 ccount（陷阱帧偏移 60 = epc1）：卡死时读 mark[3]
     * 就知道主流程停在哪条指令上。§715: PC 采样块已删（腾 IRAM 给 PWR 诊断）。 */
    __asm__ __volatile__("rsr %0, ccount" : "=r"(cc));
    g_isr_cc = cc;
    /* §708: 删掉旧的"WINDOWBASE 首违例记录"块（§344）——它早已完成使命，
     * 这里腾出的 IRAM 给中断屏蔽/恢复用。 */
    jitter_sample(cc);
#ifdef S3_TIMER_DISPATCH_IN_ISR
    /* §1631 ★★★★★ 库的定时器必须在**本 ISR 里**驱动。
     * 扫描是同步阻塞在库里的（`Start wifi scan` 之后再无输出 = 卡死），
     * 它等的超时/信道切换全靠 `ieee80211_timer_process`；而那个派发
     * 之前只在任务上下文跑 ⇒ 正好被阻塞住 ⇒ 死锁。
     * 放进 ISR 后，任务阻塞期间超时照样推进。 */
    {
        extern void s3_ets_timer_dispatch(void);
        s3_ets_timer_dispatch();
    }
#endif
    s3_timer_rearm();
    s3_wdt_kick();
#ifdef S3_TICK_DEFER
    /* §964：tick 只在这里计数 —— 纯内存 +1，**不做任何窗口轮转**。
     * 真正的 os_sched_tick() 交给调度主循环在任务上下文里调
     * （port_virtual_tick()，见 console.c）。
     * 原因（真板取证）：ISR 里 s3_timer_irq→s3_win_tramp→os_sched_tick
     * 是这条链上的第 3~4 次窗口旋转，到 os_sched_tick 的
     * `entry a1, 144` 时真板抛 cause=0 IllegalInstruction，
     * EPC1 正好等于 os_sched_tick 入口，PS=0x00060031（EXCM=1、WOE=0）。 */
    {
        extern u64 g_c6os_ticks;
        extern void s3_isr_timeout_scan(void);
        volatile u32 *tp = (volatile u32 *)0x50001580u;

        *tp = *tp + 1u;
        g_c6os_ticks = g_c6os_ticks + 1u;   /* §1334：时间推进不再依赖任务 */
        /* §1507 ★★★★ **超时扫描绝不能在这里做**。
         *
         * `s3_isr_timeout_scan` 是 windowed C 函数、而且链接在 flash
         * （0x420105ac）。从 ISR 里用 call8 调它 = 在 EXCM=1 的中断上下文里
         * 做窗口轮转，真板现场：
         *   exccause=0x0（非法指令）、epc1=0x420105ac(s3_isr_timeout_scan)、
         *   a0=0x8037a1fd（**带 CALLINC 标记的返回地址**被当指令地址）、
         *   ws=0xaa02。
         * 它每 10ms 跑一次，所以现象是"同一配置有时 290 行、有时 468 行"。
         * 改到任务上下文（console.c 的 port_virtual_tick 里）执行。 */
#ifdef S3_ISR_TIMEOUT_SCAN
        s3_isr_timeout_scan();
#endif
    }
#endif
    {
        /* §§1336：诊断块已移除，为 ISR 超时扫描腾出 IRAM */
    }
#ifndef S3_MINIMAL_ISR
    if (port_cur_ctx() != 0) {
        s3_isr_mark(1u);
        port_irq_fill(frame_sp);
        s3_isr_mark(2u);
    } else {
        s3_isr_mark(3u);
    }
#else
    (void)frame_sp;
#endif
    /* §1509 ★★★★ **中断里绝不能 call8 进 windowed C 函数**。
     * `port_isr_enter()` 定义在 console.c（windowed + flash），它内部又调
     * `port_core_id()` ⇒ 在 EXCM=1 的中断上下文里连着做两层窗口轮转。
     * 真板现场：`epc1=0x40378dfb`（= **port_core_id+3**）、
     * `exccause=0x1d`、`excvaddr=0x90119ac0`、`windowbase=9`、
     * `windowstart=0xaaaa` —— 全是坏账目。单核，直接内存加一即可。 */
    { extern volatile u32 g_isr_nest[]; g_isr_nest[0] = g_isr_nest[0] + 1u; }
    s3_isr_mark(4u);
    {
        /* 诊断：记录进入 os_sched_tick 的次数（RTC 0x50000708），
         * 与 0x50000700（INR 计数）对比，判断 tick 推进是否被跳过。 */
        static u32 st_n;
        volatile u32 *ic = (volatile u32 *)0x50000708u;
        st_n = st_n + 1u;
        if ((st_n & 0xFFu) == 0u) { ic[0] = st_n; }
    }
#ifndef S3_TICK_DEFER
#ifdef S3_ONE_ABI
    /* §891 全 windowed ABI：本 ISR 在 IRAM(0x40379xxx)，os_sched_tick 在
     * flash(0x420189a4)，GCC 的 -mlongcalls 生成 `l32r a8; callx8 a8`。
     * 真板证据：epc1=os_sched_tick 入口，a1=0，excvaddr=0 —— 进 os_sched_tick
     * 时窗口没有轮转（callx8 只置 CALLINC、不推进 WINDOWSTART），
     * 于是 `entry a1,144` 拿到错的 a1。
     * 和任务入口一样，改用近处(0x40379858，call8 范围内)的 s3_win_tramp：
     * 它先由硬件 call8 轮转好窗口，再 callx8 远端真正入口。 */
    __asm__ __volatile__(
        "mov    a12, %0\n\t"
        "call8  s3_win_tramp\n\t"
        :
        : "r"(os_sched_tick)
        : "a12", "a0", "memory");
#else
    os_sched_tick();
#endif
#endif /* S3_TICK_DEFER */
    s3_isr_mark(5u);
    /* §2347 **让库注册的 ISR 第一次从硬件中断路径被调用**
     * （评审 docs/ARCH-REVIEW.md 建议的最小改动）。
     * 用函数指针做晚绑定，IRAM 侧只多一次间接调用。 */
    /* §NEW ★★★★★ **本 ISR 里绝不能进 windowed 代码**（连合法桥也不行）。
     *
     * 迭代实测（真板 GDB，0x50000100）：
     *   ① 旧写法 `g_isr_poll_late()` = call0 里 `callx0` 进 windowed 的
     *     `s3_wifi_isr_poll`（`entry a1,48`）：double exception，
     *     depc = s3_wifi_isr_poll 的 entry、epc1=0x40378c39(port_putc+0x29)、
     *     ps=0x00060010(EXCM=1)、windowbase=0xa、windowstart=0x550。
     *   ② 改走 `s3_win_call_isr_poll` 桥（PS.WOE=1 + `a9=sp` + `callx8`，
     *     与真板已验证的 s3_win_call_timer_dispatch 同款）：**现场一字不变**,
     *     depc 仍然 = s3_wifi_isr_poll 的 entry(0x42013664)、cause=0。
     *   ⇒ 结论：`entry` 在本端口的 level-1 中断上下文里根本不能执行
     *     （`_vec_level1` 用 `rotw -1` 借寄存器，窗口账目不是 windowed ABI
     *     期望的"call8 之后"状态；EXCM=1 又让任何窗口事件升级成
     *     double exception）。与 ABI 用什么 call 无关，所以桥也救不了。
     *
     * 现在的做法：ISR 侧**只置一个 pending 位**（纯内存写，零 ABI 跨越），
     * 真正的 `s3_wifi_isr_poll()` 由任务上下文里已有的泵执行 ——
     * `s3_delay_advance()`（每 10 tick）和 `s3_real_wait_ms()`（每 1ms）
     * 早就无条件在调它（§1745/§1845），所以轮询频率不受影响。 */
    if (g_isr_poll_late != 0) { g_isr_poll_pend = 1u; }
#ifdef S3_ISR_POLL_BRIDGE
    /* 实验开关：保留"从 ISR 走桥"这条路径用于对照（会复位，别开）。 */
    if (g_isr_poll_late != 0) { s3_win_call_isr_poll(g_isr_poll_late); }
#endif
    if (g_hook != 0) {
        g_hook();
    }
    { extern volatile u32 g_isr_nest[];
      if (g_isr_nest[0] != 0u) { g_isr_nest[0] = g_isr_nest[0] - 1u; } }
#ifdef S3_NO_PREEMPT
    /* 关掉"定时器抢占切换"（§235）。
     *
     * 原因：Xtensa 只有 4 个窗口，windowed 调用链在深度 ≤3 时祖先窗口还活在
     * 寄存器文件里；在中断里直接切走 = 让另一个任务去轮转窗口文件 ⇒ 回来时
     * 祖先窗口已被覆盖，`retw` 用错 a0（真板上表现为 cause=0/29、a0 垃圾、
     * a1 变成 0x3fcb95f2 这种值）。
     *
     * 关掉抢占后，所有切换都只发生在**显式阻塞点**（sem/queue pend、delay），
     * 而那些调用都经过 port/s3/w2c.S 的壳 —— 壳在进内核前会把祖先窗口
     * spill 到任务自己的栈上（WIN_SPILL），所以寄存器文件在切换那一刻是干净的。
     * 代价：任务是协作式的（不会时间片轮转），我们的任务都会阻塞，够用。 */
    return 0;
#else
    return s3_timer_preempt_flash();
#endif
}
