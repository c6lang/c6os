#include "c6os/types.h"
#include "c6os/port.h"

#define COM1 0x3F8u

static void outb(u32 port, u8 v)
{
    __asm__ __volatile__("outb %0, %w1" : : "a"(v), "Nd"(port));
}

static u8 inb(u32 port)
{
    u8 v;
    __asm__ __volatile__("inb %w1, %0" : "=a"(v) : "Nd"(port));
    return v;
}

/* ---- PC/MC146818 CMOS RTC ------------------------------------------------
 * QEMU 默认把宿主当前时间写进 CMOS（REG_B=0x02：BCD + 24 小时制）。墙钟不能
 * 再用固定起点 1700000000：Alpine 的 ssl_client 会校验服务器证书，2023 年的
 * 假时间会让新证书一律 "not yet valid"，wget HTTPS 必败。
 * 寄存器见 QEMU 的 include/hw/rtc/mc146818rtc_regs.h。 */
#define RTC_IO_INDEX   0x70u
#define RTC_IO_DATA    0x71u
#define RTC_SEC        0x00u
#define RTC_MIN        0x02u
#define RTC_HOUR       0x04u
#define RTC_DAY        0x07u
#define RTC_MON        0x08u
#define RTC_YEAR       0x09u
#define RTC_CENTURY    0x32u

static u8 cmos_read_(u8 reg)
{
    outb(RTC_IO_INDEX, reg);
    return inb(RTC_IO_DATA);
}

static u32 cmos_bcd_(u8 v)
{
    return ((u32)(v >> 4) * 10u) + (u32)(v & 0x0fu);
}

/* 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）。 */
static u64 days_from_civil_(u32 y, u32 m, u32 d)
{
    u32 era;
    u32 yoe;
    u32 mp;
    u32 doe;

    y -= (m <= 2u) ? 1u : 0u;
    era = y / 400u;
    yoe = y - era * 400u;
    mp = (m > 2u) ? (m - 3u) : (m + 9u);
    doe = yoe * 365u + yoe / 4u - yoe / 100u +
          (153u * mp + 2u) / 5u + d - 1u;
    return (u64)era * 146097ull + (u64)doe - 719468ull;
}

u64 port_wallclock_sec(void)
{
    u32 sec = cmos_bcd_(cmos_read_(RTC_SEC));
    u32 min = cmos_bcd_(cmos_read_(RTC_MIN));
    u32 hour = cmos_bcd_(cmos_read_(RTC_HOUR));
    u32 day = cmos_bcd_(cmos_read_(RTC_DAY));
    u32 mon = cmos_bcd_(cmos_read_(RTC_MON));
    u32 year = cmos_bcd_(cmos_read_(RTC_YEAR)) +
               cmos_bcd_(cmos_read_(RTC_CENTURY)) * 100u;

    /* CMOS 全 0xFF/0（没有 RTC）时年份会算出 16665，回退 TSC 假时钟。 */
    if (year < 1970u || year > 2100u) { return 0ull; }
    return days_from_civil_(year, mon, day) * 86400ull +
           (u64)hour * 3600ull + (u64)min * 60ull + (u64)sec;
}

extern void x86_irq_init(void);

u32 port_core_id(void)
{
    return 0u;
}

void port_init(void)
{
    outb(COM1 + 1u, 0x00u);
    outb(COM1 + 3u, 0x80u);
    outb(COM1 + 0u, 0x01u);
    outb(COM1 + 1u, 0x00u);
    outb(COM1 + 3u, 0x03u);
    outb(COM1 + 2u, 0xC7u);
    outb(COM1 + 4u, 0x0Bu);
    x86_irq_init();
}

static u8 g_last_cr;

/* ---- VGA 文本控制台（80x25，物理 0xB8000） ------------------------------
 * stage1 把 0..4MB 恒等映射了（见 mmu.c「内核低端 0..4MB identity」），
 * 0xB8000 正好落在里面，所以这里按恒等地址直接写显存，不经过
 * port_phys_map() 的 DMAP 窗口——控制台必须比 mmu 初始化更早可用。
 * QEMU 上这是真 VGA 显存；c6simc6 里是普通 RAM，由 src/vga.c6 渲染成
 * canvas 上的 80x25 文本画面（web/index.html 的「VGA 显示」面板）。
 * 串口输出保留：两个控制台同时有输出，xterm 和 VGA 都能看。 */
#define VGA_TXT      ((volatile u16 *)(u64)0xB8000u)
#define VGA_COLS     80u
#define VGA_ROWS     25u
#define VGA_CRT_I    0x3D4u
#define VGA_CRT_D    0x3D5u
#define VGA_ATTR     0x0700u     /* 黑底浅灰：属性字节 */
#define VGA_BLANK    0x0720u     /* 空格 + 属性 */

static u32 g_vga_row;
static u32 g_vga_col;
static u32 g_vga_ready;
static u32 g_vga_esc;            /* ANSI 转义序列过滤状态 */

static void vga_cursor_(void)
{
    u32 pos = g_vga_row * VGA_COLS + g_vga_col;

    outb(VGA_CRT_I, 0x0Fu);
    outb(VGA_CRT_D, (u8)(pos & 0xffu));
    outb(VGA_CRT_I, 0x0Eu);
    outb(VGA_CRT_D, (u8)((pos >> 8) & 0xffu));
}

static void vga_scroll_(void)
{
    u32 i;

    for (i = 0; i < (VGA_ROWS - 1u) * VGA_COLS; i++) {
        VGA_TXT[i] = VGA_TXT[i + VGA_COLS];
    }
    for (i = (VGA_ROWS - 1u) * VGA_COLS; i < VGA_ROWS * VGA_COLS; i++) {
        VGA_TXT[i] = (u16)VGA_BLANK;
    }
    g_vga_row = VGA_ROWS - 1u;
}

static void vga_init_(void)
{
    u32 i;

    if (g_vga_ready != 0u) {
        return;
    }
    g_vga_ready = 1u;
    g_vga_row = 0u;
    g_vga_col = 0u;
    for (i = 0; i < VGA_ROWS * VGA_COLS; i++) {
        VGA_TXT[i] = (u16)VGA_BLANK;
    }
    /* 光标形状：扫描线 14..15，和 vgacon 的默认值一致。不写的话 CRTC 0x0A
     * 的 0x20 位可能处于「光标关闭」状态。 */
    outb(VGA_CRT_I, 0x0Au);
    outb(VGA_CRT_D, 0x0Eu);
    outb(VGA_CRT_I, 0x0Bu);
    outb(VGA_CRT_D, 0x0Fu);
    vga_cursor_();
}

static void vga_newline_(void)
{
    g_vga_col = 0u;
    if (g_vga_row + 1u >= VGA_ROWS) {
        vga_scroll_();
    } else {
        g_vga_row++;
    }
}

static void vga_putc_(u8 c)
{
    if (g_vga_ready == 0u) {
        vga_init_();
    }
    /* ANSI 转义序列不上屏：文本控制台没有颜色，原样打出来就是一堆
     * ^[[1;32m。ESC [ 后跟 0x40..0x7E 的终止符。 */
    if (g_vga_esc == 1u) {
        g_vga_esc = (c == (u8)'[') ? 2u : 0u;
        return;
    }
    if (g_vga_esc == 2u) {
        if (c >= 0x40u && c <= 0x7Eu) {
            g_vga_esc = 0u;
        }
        return;
    }
    if (c == 0x1Bu) {
        g_vga_esc = 1u;
        return;
    }
    if (c == (u8)'\n') {
        vga_newline_();
    } else if (c == (u8)'\r') {
        g_vga_col = 0u;
    } else if (c == (u8)'\b') {
        if (g_vga_col > 0u) {
            g_vga_col--;
        }
    } else if (c == (u8)'\t') {
        g_vga_col = (g_vga_col + 8u) / 8u * 8u;
        if (g_vga_col >= VGA_COLS) {
            vga_newline_();
        }
    } else if (c >= 0x20u) {
        VGA_TXT[g_vga_row * VGA_COLS + g_vga_col] =
            (u16)(VGA_ATTR | (u32)c);
        g_vga_col++;
        if (g_vga_col >= VGA_COLS) {
            vga_newline_();
        }
    } else {
        return;                  /* 其它控制字符忽略 */
    }
    vga_cursor_();
}

static void putc_raw(u8 c)
{
    u32 guard = 0;

    while ((inb(COM1 + 5u) & 0x20u) == 0u) {
        guard++;
        if (guard > 2000000u) {
            return;
        }
    }
    outb(COM1, c);
}

void port_putc(int ch)
{
    u8 c = (u8)(ch & 0xff);

    /* 控制台是裸 UART，没有 tty 层的 ONLCR：只发 LF 时终端只下移不回列，
     * 内核日志和用户态输出会混成锯齿状。这里按 uart_console_write 的做法
     * 在 LF 前补 CR；已经是 CRLF 的流靠 g_last_cr 去重。 */
    if (c == '\n' && g_last_cr == 0u) {
        putc_raw('\r');
    }
    putc_raw(c);
    /* VGA 文本控制台：LF 的 CR 由 vga_putc_ 自己处理，所以传原始字节。 */
    vga_putc_(c);
    g_last_cr = (u8)(c == '\r' ? 1u : 0u);
}

int port_getc(void)
{
    if ((inb(COM1 + 5u) & 0x01u) == 0u) {
        return -1;
    }
    return (int)inb(COM1);
}

void port_puts(const char *s)
{
    while (*s != '\0') {
        port_putc((int)*s);
        s++;
    }
}

static u64 g_last_tsc;

static u64 rdtsc(void)
{
    u32 lo;
    u32 hi;

    __asm__ __volatile__("rdtsc" : "=a"(lo), "=d"(hi));
    return ((u64)hi << 32) | (u64)lo;
}

void port_idle(void)
{
    /* PIT 100Hz 已接管时基，睡眠等中断即可。 */
    __asm__ __volatile__("sti");
    __asm__ __volatile__("hlt");
}

void port_reboot(void)
{
    for (;;) {
        __asm__ __volatile__("cli; hlt");
    }
}

void port_panic_halt(void)
{
    __asm__ __volatile__("cli");
    while (1) {
        __asm__ __volatile__("hlt");
    }
}

/* shell 里 exit / 所有进程退出：通知 QEMU 关机（isa-debug-exit，iobase 0x501）。
 * 批处理 QEMU 没挂这个设备，写端口是无害 no-op，随后照旧 hlt 等 timeout。 */
void port_qemu_exit(void)
{
    /* isa-debug-exit 默认 iobase=0x501 / iosize=2，必须写 16 位宽度，
     * QEMU 的 write handler 会在 width != iosize 时忽略（写 4 字节不退出）。 */
    __asm__ __volatile__("outw %0, %w1" : : "a"((u16)0u), "Nd"((u16)0x501u));
    port_panic_halt();
}

void port_mark(u32 v)
{
    (void)v;
}

u32 port_virtual_tick(void)
{
    return 0;
}

void port_delay_ms(u32 ms)
{
    /* TSC 已经标定过：port_cycles() 的计数口径是**纳秒**（见 irq.c 的
     * tsc_calibrate_）。以前这里拿 raw TSC 按 1GHz 估（ms * 1000000），
     * 真机 TSC 标定出 2.2GHz 之后所有延时都短了一半多 —— tsig 的
     * 200×1ms 循环 ~90ms 就跑完，Chrome 的超时时序也会跟着偏。 */
    u64 end = port_cycles() + (u64)ms * 1000000ull;

    while (port_cycles() < end) {
        __asm__ __volatile__("pause");
    }
}
