#include "c6os/types.h"
#include "c6os/port.h"

typedef struct {
    u16 off_lo;
    u16 sel;
    u8 ist;
    u8 type;
    u16 off_mid;
    u32 off_hi;
    u32 zero;
} __attribute__((packed)) IdtEntry;

typedef struct {
    u16 limit;
    u64 base;
} __attribute__((packed)) IdtPtr;

static IdtEntry g_idt[256];
static IdtPtr g_idtp;

u32 g_in_task;
u32 g_in_isr;
/* 无内核的 hello 载荷也链接本文件：弱符号兜底。 */
__attribute__((weak)) void *g_cur_ctx;
__attribute__((weak)) void *g_sched_sp;
__attribute__((weak)) void os_sched_tick(void) {}

extern void irq0_stub(void);
extern void irq1_stub(void);

/* PS/2 键盘（IRQ1）：真正解析扫描码的是 linux/evdev.c 的 os_kbd_scancode()
 * （它要把 set-1 扫描码翻成 Linux keycode 再塞进 evdev 队列）。port 层不认识
 * 键盘语义，用弱符号兜底，guest 内核里被 evdev.c 的强符号覆盖。 */
__attribute__((weak)) void os_kbd_scancode(u8 sc)
{
    (void)sc;
}

static void outb(u16 port, u8 v)
{
    __asm__ __volatile__("outb %0, %1" : : "a"(v), "Nd"(port));
}

static u8 inb(u16 port)
{
    u8 v;

    __asm__ __volatile__("inb %1, %0" : "=a"(v) : "Nd"(port));
    return v;
}

static void gate(int n, void (*fn)(void))
{
    u64 a = (u64)fn;

    g_idt[n].off_lo = (u16)(a & 0xFFFFu);
    g_idt[n].sel = 0x08u;
    g_idt[n].ist = 0;
    g_idt[n].type = 0x8Eu;
    g_idt[n].off_mid = (u16)((a >> 16) & 0xFFFFu);
    g_idt[n].off_hi = (u32)(a >> 32);
    g_idt[n].zero = 0;
}

/* 给 personality 用：安装指定 DPL 的门（int 0x80 需要 DPL3）。
 * type 字节的 bit6..5 是 DPL；0x8E 是"64 位中断门、P=1、DPL0"。 */
void x86_idt_set(int n, void (*fn)(void), u8 dpl)
{
    gate(n, fn);
    g_idt[n].type = (u8)(0x8Eu | (u8)((dpl & 3u) << 5));
}

static void pic_remap(void)
{
    outb(0x20u, 0x11u);
    outb(0xA0u, 0x11u);
    outb(0x21u, 0x20u);
    outb(0xA1u, 0x28u);
    outb(0x21u, 0x04u);
    outb(0xA1u, 0x02u);
    outb(0x21u, 0x01u);
    outb(0xA1u, 0x01u);
    outb(0x21u, 0xFEu);   /* 只开 IRQ0 */
    outb(0xA1u, 0xFFu);
}

static void pit_init(void)
{
    u32 div = 11931u;     /* 1193182 / 100 */

    outb(0x43u, 0x36u);
    outb(0x40u, (u8)(div & 0xFFu));
    outb(0x40u, (u8)((div >> 8) & 0xFFu));
}

/* ---- TSC 频率标定：让 port_cycles() 的返回值真的是纳秒 ----------------
 *
 * 上层一律按"1 个 port_cycles 计数 = 1ns"在算（linux/proc.c 的 alarm/
 * itimer/timerfd、clock_gettime、/proc/uptime，linux/socket.c 的自旋预算，
 * linux/fs.c 的 mtime）。可 rdtsc 数的是 TSC，频率等于 CPU 基频 —— 这台
 * Xeon 是 2.2GHz，不是 1GHz。直接交出去，所有时间都跑快 2.2 倍：
 * ping -i 1 变成 0.45s 一发、sleep 1 只睡 0.45s、date 也是 2.2 倍速。
 *
 * 启动时用 PIT 通道 2 标定（通道 0 正跑着调度 tick，不能动）：通道 2 在
 * gate 拉高后从 65535 递减，1193182/65535 ≈ 54.93ms 后 port 0x61 的 bit5
 * （timer 2 OUT）拉高。量 4 段共 ~220ms 换算成 TSC 频率。标定失败或结果
 * 离谱（有的虚拟机不实现通道 2）就退回 1GHz 的老口径，行为与以前一致。 */
static u64 g_tsc_hz = 1000000000ull;
static u64 g_ns_mul = 0ull;                /* ns = (rdtsc * g_ns_mul) >> 32 */

static u64 rdtsc_(void)
{
    u32 lo = 0u;
    u32 hi = 0u;

    __asm__ __volatile__("rdtsc" : "=a"(lo), "=d"(hi));
    return ((u64)hi << 32) | (u64)lo;
}

/* 量一段 65535/1193182 秒的 TSC 数；返回 0 表示通道 2 没有反应。 */
static u64 pit2_window_(void)
{
    u64 t0;
    u64 t1;
    u8 v = (u8)(inb(0x61u) & 0xFCu);

    outb(0x61u, v);                        /* gate2=0、喇叭数据位清掉 */
    outb(0x43u, 0xB0u);                    /* 通道 2、模式 0（单次）、先低后高 */
    outb(0x42u, 0xFFu);
    outb(0x42u, 0xFFu);
    outb(0x61u, (u8)(v | 0x01u));          /* gate2=1：开始递减 */
    t0 = rdtsc_();
    for (;;) {
        t1 = rdtsc_();
        if ((inb(0x61u) & 0x20u) != 0u) {  /* OUT2 拉高 = 计到 0 */
            return t1 - t0;
        }
        if ((t1 - t0) > 4000000000ull) {   /* 等太久：认失败（别卡住启动） */
            return 0ull;
        }
    }
}

static void tsc_calibrate_(void)
{
    u64 sum = 0ull;
    u64 hz;
    u32 k = 0u;
    u8 save = inb(0x61u);

    while (k < 4u) {
        u64 d = pit2_window_();

        if (d == 0ull) {
            break;
        }
        sum = sum + d;
        k++;
    }
    outb(0x61u, save);                     /* 喇叭/门控恢复原状 */
    if (k < 2u) {                          /* 至少两段才敢算 */
        return;
    }
    hz = (sum * 1193182ull) / ((u64)k * 65535ull);
    if (hz < 500000000ull || hz > 20000000000ull) {
        return;
    }
    g_tsc_hz = hz;
    g_ns_mul = (1000000000ull << 32) / hz;
}

/* 8042 的每次命令/数据写都要先等输入缓冲空（状态位 1），否则字节会被丢掉：
 * 丢一次"写配置字节"就会把键盘时钟位（bit4）留在"禁止"上，之后 QEMU 的
 * sendkey 一个扫描码都进不来。 */
static void kbd_wait_write_(void)
{
    u32 i;

    for (i = 0u; i < 100000u; i++) {
        if ((inb(0x64u) & 0x02u) == 0u) {
            return;
        }
    }
}

static void kbd_wait_read_(void)
{
    u32 i;

    for (i = 0u; i < 100000u; i++) {
        if ((inb(0x64u) & 0x01u) != 0u) {
            return;
        }
    }
}

static void kbd_hw_init_(void)
{
    u8 st;
    u8 cfg;

    st = inb(0x64u);
    while ((inb(0x64u) & 0x01u) != 0u) {
        (void)inb(0x60u);             /* 清空上电残留的输出缓冲 */
    }
    kbd_wait_write_();
    outb(0x64u, 0xAEu);               /* 使能第一端口（键盘） */
    kbd_wait_write_();
    outb(0x64u, 0x20u);               /* 读 8042 配置字节 */
    kbd_wait_read_();
    cfg = inb(0x60u);
    port_puts("[kbd] 8042 st=");
    port_putc((int)"0123456789abcdef"[(st >> 4) & 15u]);
    port_putc((int)"0123456789abcdef"[st & 15u]);
    port_puts(" cfg=");
    port_putc((int)"0123456789abcdef"[(cfg >> 4) & 15u]);
    port_putc((int)"0123456789abcdef"[cfg & 15u]);
    port_puts("\n");
    cfg = (u8)((cfg | 0x01u) & (u8)~0x10u);   /* 开键盘中断、开键盘时钟 */
    kbd_wait_write_();
    outb(0x64u, 0x60u);               /* 写回配置字节 */
    kbd_wait_write_();
    outb(0x60u, cfg);
}

void x86_irq_init(void)
{
    u32 i = 0;

    while (i < 256u) {
        gate((int)i, irq0_stub);
        i++;
    }
    g_idtp.limit = (u16)(sizeof(g_idt) - 1u);
    g_idtp.base = (u64)&g_idt[0];
    __asm__ __volatile__("lidt %0" : : "m"(g_idtp));
    pic_remap();
    /* IRQ1 = PS/2 键盘：IDT 里所有向量先都指向 irq0_stub，这里把 0x21 换成
     * 专用 stub；再打开 8042 第一端口、清配置字节里的"禁止键盘时钟"位、
     * 打开键盘中断，最后解除 PIC 的 IRQ1 掩码。 */
    gate(0x21, irq1_stub);
    kbd_hw_init_();
    outb(0x21u, (u8)(inb(0x21u) & (u8)~0x02u));
    pit_init();
    tsc_calibrate_();      /* 标定 TSC：就在开中断之前，不受调度干扰 */
    __asm__ __volatile__("sti");
}

/* ---- i8042 键盘轮询（G2 真输入路径） ------------------------------------
 * PIC 目前只开 IRQ0；不额外开 IRQ1，而是在 200Hz 定时器里轮询 i8042 的
 * 输出缓冲。QEMU monitor 的 sendkey 也走同一颗 8042，所以测试既能注入
 * C6EVIOCINJECT，也能走真实扫描码路径。鼠标字节（status bit5）暂时丢弃。 */
__attribute__((weak)) void lx_evdev_push(u16 type, u16 code, i32 value)
{
    (void)type;
    (void)code;
    (void)value;
}

static u8 g_kbd_shift;

static u16 kbd_map_(u8 sc)
{
    switch (sc) {
    case 0x1C: return 28u;   /* Enter */
    case 0x1E: return 30u;   /* A */
    case 0x1F: return 31u;   /* S */
    case 0x20: return 32u;   /* D */
    case 0x21: return 33u;   /* F */
    case 0x22: return 34u;   /* G */
    case 0x23: return 35u;   /* H */
    case 0x24: return 36u;   /* J */
    case 0x25: return 37u;   /* K */
    case 0x26: return 38u;   /* L */
    case 0x2C: return 44u;   /* Z */
    case 0x2D: return 45u;   /* X */
    case 0x2E: return 46u;   /* C */
    case 0x2F: return 47u;   /* V */
    case 0x30: return 48u;   /* B */
    case 0x31: return 49u;   /* N */
    case 0x32: return 50u;   /* M */
    case 0x39: return 57u;   /* Space */
    case 0x10: return 16u;   /* Q */
    case 0x11: return 17u;   /* W */
    case 0x12: return 18u;   /* E */
    case 0x13: return 19u;   /* R */
    case 0x14: return 20u;   /* T */
    case 0x15: return 21u;   /* Y */
    case 0x16: return 22u;   /* U */
    case 0x17: return 23u;   /* I */
    case 0x18: return 24u;   /* O */
    case 0x19: return 25u;   /* P */
    default: return 0u;
    }
}

void x86_kbd_poll(void)
{
    u32 n = 0u;

    while (n < 16u) {
        u8 st = inb(0x64u);
        u8 sc;

        if ((st & 0x01u) == 0u) {
            break;
        }
        sc = inb(0x60u);
        n++;
        if ((st & 0x20u) != 0u) {
            continue;                  /* PS/2 鼠标字节 */
        }
        if (sc == 0x2Au || sc == 0x36u) {
            g_kbd_shift = 1u;
            continue;
        }
        if (sc == 0xAAu || sc == 0xB6u) {
            g_kbd_shift = 0u;
            continue;
        }
        if (sc == 0xE0u || sc == 0xE1u) {
            continue;                  /* 扩展前缀：第一版忽略 */
        }
        {
            u8 code = (u8)(sc & 0x7Fu);
            u16 key = kbd_map_(code);

            if (key != 0u) {
                lx_evdev_push(1u, key, (sc & 0x80u) != 0u ? 0 : 1);
                lx_evdev_push(0u, 0u, 0);   /* EV_SYN/SYN_REPORT */
            }
        }
    }
}

u32 port_in_isr(void)
{
    return g_in_isr;
}

void port_isr_enter(void)
{
    g_in_isr = g_in_isr + 1u;
}

void port_isr_exit(void)
{
    if (g_in_isr != 0u) {
        g_in_isr = g_in_isr - 1u;
    }
}

/* 返回"纳秒口径"的周期数：上层全部按 1 计数 = 1ns 用，所以这里把 rdtsc
 * 按标定出来的 TSC 频率缩放（见上面的 tsc_calibrate_）。没标定成功时
 * g_ns_mul 还是 0，就原样返回 raw TSC —— 和以前 1GHz 假设的行为一致。 */
u64 port_cycles(void)
{
    u64 t = rdtsc_();

    if (g_ns_mul == 0ull) {
        return t;
    }
    return (u64)(((unsigned __int128)t * (unsigned __int128)g_ns_mul) >> 32);
}

u64 port_tsc_hz(void)
{
    return g_tsc_hz;
}

u32 port_atomic_cas(volatile u32 *p, u32 expect, u32 newv)
{
    if (p == 0) {
        return 0u;
    }
    return __sync_bool_compare_and_swap(p, expect, newv) ? 1u : 0u;
}

void os_test_set_isr(u32 v)
{
    g_in_isr = v;
}

void port_enter_task(void)
{
    g_in_task = 1u;
}

void port_leave_task(void)
{
    g_in_task = 0u;
}

/* IRQ1 入口：读 8042 输出缓冲、EOI、交给 evdev。 */
/* 迟到的中断补救：带数据盘启动的路径会把 PIC 掩码重置回 0xFE，IRQ1 从此
 * 被掩掉 —— 键盘一个扫描码都进不来（D.23 的现场）。第一个系统调用时补一次：
 * 重新装 0x21 的门、解除 IRQ1 掩码。刻意不碰 IRQ0/PIT：定时器/抢占在那条
 * 启动路径上本来就不 tick，把它"复活"是另一件事，会和 G5 的验证互相干扰。 */
void x86_irq_late_init(void)
{
    gate(0x21, irq1_stub);
    outb(0x21u, (u8)(inb(0x21u) & (u8)~0x02u));
}

void x86_kbd_irq(void)
{
    u8 sc = inb(0x60u);

    outb(0x20u, 0x20u);               /* EOI master PIC */
    os_kbd_scancode(sc);
}

int x86_irq_handler(void)
{
    /* 诊断/兜底：IRQ1 没来时靠定时器轮询 8042 输出缓冲。
     * 串口里 [kbd-poll] 出现而 [kbd] 不出现，就说明是 IRQ 路由的问题。 */
    while ((inb(0x64u) & 0x01u) != 0u) {
        u8 sc = inb(0x60u);
        static u32 poll_n;

        if (poll_n < 8u) {
            poll_n++;
            port_puts("[kbd-poll] sc=");
            port_putc((int)"0123456789abcdef"[(sc >> 4) & 15u]);
            port_putc((int)"0123456789abcdef"[sc & 15u]);
            port_puts("\n");
        }
        os_kbd_scancode(sc);
    }
    os_sched_tick();
    outb(0x20u, 0x20u);
    if (g_in_task != 0u && g_cur_ctx != 0) {
        return 1;
    }
    return 0;
}
