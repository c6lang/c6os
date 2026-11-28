/* G8：ACPI S3（suspend-to-RAM）挂起 / 恢复。
 *
 * 入口：guest 里 `echo mem > /sys/power/state`（linux/fs.c 的可写虚拟节点），
 * 写路径同步调用本文件的 lx_pm_suspend()：
 *
 *   1. 记录挂起前的墙钟（CMOS RTC 直接读，见 port/x86_64/console.c）；
 *   2. 写 QEMU pc 机器的 PM1a_CNT（0x604）SLP_TYP=5(S3) | SLP_EN；
 *   3. 虚拟机在这一条 outw 之后被 hypervisor 挂起，恢复时从下一条指令继续；
 *   4. 恢复后重放 fb 内容（面板可能丢内容）、把睡过头的等待者全部唤醒。
 *
 * 为什么这里不需要"冻结用户态"：本内核单 CPU + 协作式调度，挂起发生在写
 * /sys/power/state 的那个系统调用上下文里，内核不会切出去，用户态根本没有
 * 机会跑。真上 SMP 时才需要冻结器（D.47.6 第 5 步）。
 */
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "c6os/linux_dev.h"

#define PM1A_CNT_PORT   0x604u   /* ICH9-LPC PM1a_CNT_BLK（QEMU pc） */
#define PM_SLP_TYP_MASK (7u << 10)
#define PM_SLP_TYP_S3   5u       /* ACPI S3 的 SLP_TYP（PC 芯片组的 SLP_TYPx 编码） */       /* SLP_TYP=5 → S3（suspend to RAM） */
#define PM_SLP_EN       (1u << 13)

static u64 g_pm_count;           /* 成功挂起并恢复的次数（门限脚本要看） */

static void pm_outw_(u16 port, u16 v)
{
    __asm__ __volatile__("outw %0, %1" : : "a"(v), "Nd"(port));
}

static void pm_outb_(u16 port, u8 v)
{
    __asm__ __volatile__("outb %0, %1" : : "a"(v), "Nd"(port));
}

static u16 pm_inw_(u16 port)
{
    u16 v;

    __asm__ __volatile__("inw %1, %0" : "=a"(v) : "Nd"(port));
    return v;
}

static void pm_hex64_(u64 v)
{
    static const char *const hx = "0123456789abcdef";
    int sh;

    port_puts("0x");
    for (sh = 60; sh >= 0; sh -= 4) {
        port_putc((int)hx[(v >> (u32)sh) & 15ull]);
    }
}

int lx_pm_suspend(void)
{
    u64 t0 = port_wallclock_sec();
    u64 t1;
    u16 cnt;

    /* 唤醒源先不编程（RTC alarm 是 D.47.6 第 6 步）：这里靠宿主侧
     * QMP system_wakeup 唤醒，QEMU 场景下与 RTC alarm 等价。 */
    port_puts("[pm] suspend-enter s3, wall=");
    pm_hex64_(t0);
    port_puts("\n");

    /* ACPI 使能：FADT 的 SMI_CMD（PIIX4/ICH9 都是 0xB2）写 ACPI_ENABLE(0xA0)，
     * 然后轮询 PM1a_CNT 的 SCI_EN(bit0)。没有这一步，PIIX4 的 PM1_CNT 处
     * 于 legacy 模式，SLP_TYP 能写进去但不会真的进入 S3。 */
    pm_outb_(0xB2u, 0xA0u);
    {
        u32 spin;

        /* 只轮询很短一段：QEMU 的 PM1_CNT 每次读都是一次 VM exit，200k 次
         * 会白等 2 秒（G8 调试时真被它骗过一次，误以为"睡了 2 秒"）。 */
        for (spin = 0u; spin < 2000u; spin++) {
            if ((pm_inw_(PM1A_CNT_PORT) & 1u) != 0u) {
                break;
            }
        }
        port_puts("[pm] acpi-sci-en=");
        pm_hex64_((u64)(pm_inw_(PM1A_CNT_PORT) & 1u));
        port_puts("\n");
    }
    cnt = pm_inw_(PM1A_CNT_PORT);
    port_puts("[pm] pm1a-cnt before=");
    pm_hex64_((u64)cnt);
    cnt = (u16)((cnt & (u16)~PM_SLP_TYP_MASK) |
                (u16)(PM_SLP_TYP_S3 << 10) | (u16)PM_SLP_EN);
    port_puts(" write=");
    pm_hex64_((u64)cnt);
    pm_outw_(PM1A_CNT_PORT, cnt);
    port_puts(" readback=");
    pm_hex64_((u64)pm_inw_(PM1A_CNT_PORT));
    /* 有些机器（q35/老 PIIX 兼容固件）把 S3 的 SLP_TYP 挂在 0xB004 上：
     * 主口读回没有 SLP_TYP 就再试一次这条老路。 */
    if ((pm_inw_(PM1A_CNT_PORT) & PM_SLP_TYP_MASK) == 0u) {
        port_puts(" alt-b004");
        cnt = (u16)((PM_SLP_TYP_S3 << 10) | (u16)PM_SLP_EN);
        pm_outw_(0xB004u, cnt);
        port_puts(" alt-readback=");
        pm_hex64_((u64)pm_inw_(0xB004u));
    }
    port_puts("\n");

    /* resume 之后从这一行继续。 */
    t1 = port_wallclock_sec();
    port_puts("[pm] resume, wall=");
    pm_hex64_(t1);
    port_puts(" slept=");
    pm_hex64_((t1 > t0) ? (t1 - t0) : 0ull);
    port_puts("\n");

    g_pm_count++;
    lx_fb_flush();                  /* 面板可能丢了内容：整屏重放一遍 */
    lx_proc_wake_all();             /* 睡过头的等待者（定时器/看门狗）全部唤醒 */
    return 0;
}

u64 lx_pm_suspend_count(void)
{
    return g_pm_count;
}
