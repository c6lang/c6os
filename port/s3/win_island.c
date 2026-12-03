/* windowed ABI 孤岛：这里放 IDF 的闭源库和它们的 C 胶水（它们只能是 windowed）。
 * 本文件用 -mabi=windowed 单独编译，其余代码仍是 call0，两者之间只通过
 * port/s3/win_bridge.S 里的手写 trampoline 来往。
 */
#include "c6os/types.h"
#include "c6os/flash.h"
#include "wifi_creds.h"
#include "idf_cal.h"        /* §653: IDF 真板 cal_data 注入实验 */

/* os_wdt_feed/os_wdt_start 是 call0 的 C 函数，windowed 岛里要经 w2c 壳调（§228） */
extern void s3_w2c_wdt_feed(void);
extern unsigned int s3_w2c_sp_probe(void);
extern unsigned int s3_w2c_task_delay(unsigned int ticks);
extern void s3_w2c_wdt_start(unsigned int secs);

/* 内核原语（call0 侧，经 port/s3/w2c.S 的壳调用） */
extern u32 s3_w2c_current_task(void);
extern u32 s3_w2c_tick_get(void);
extern u32 s3_w2c_task_probe(u32 id, u32 what);

/* 桥进出计数（win_bridge.S 自增，供 RTC 诊断） */
u32 g_wb_in = 0;
u32 g_wb_out = 0;

/* 闭源库（windowed）专用的 mem*：库里对 memcpy/memset 的引用被 objcopy
 * 改名成 win_*，这样就不会和主世界（call0）那份混用。 */
void *win_memcpy(void *dst, const void *src, u32 n)
{
    u8 *d = (u8 *)dst;
    const u8 *s = (const u8 *)src;

    while (n--) { *d++ = *s++; }
    return dst;
}

void *win_memset(void *dst, int c, u32 n)
{
    u8 *d = (u8 *)dst;

    while (n--) { *d++ = (u8)c; }
    return dst;
}

void *win_memmove(void *dst, const void *src, u32 n) { return win_memcpy(dst, src, n); }

int win_memcmp(const void *a, const void *b, u32 n)
{
    const u8 *x = (const u8 *)a;
    const u8 *y = (const u8 *)b;

    while (n--) {
        if (*x != *y) { return (int)*x - (int)*y; }
        x++;
        y++;
    }
    return 0;
}

u32 s3_win_add(u32 a, u32 b)
{
    return a + b + 1000u;
}

/* 深递归：用来逼出 Xtensa 的寄存器窗口溢出/欠载（4 个窗口，5 层以上必然溢出）。
 * 如果我们的窗口溢出/欠载向量写错了，这里就会跑飞。 */
/* flash 段里的已知图案：用来客观测量 IROM 映射有没有偏移（只读不执行） */
__attribute__((section(".flash.rodata"), used))
const u8 g_flash_pat[8] = {0x11u, 0x22u, 0x33u, 0x44u, 0x55u, 0x66u, 0x77u, 0x88u};

u32 s3_win_flash_add(u32 a, u32 b);   /* 前向声明（下面取它的地址） */

u32 s3_win_flash_addr(void)
{
    return (u32)(const void *)s3_win_flash_add;
}

u32 s3_win_flash_pat(void)
{
    return (u32)(const void *)g_flash_pat;
}

/* 放在 flash 段（IROM）里的 windowed 函数：验证"从 flash 执行 windowed 代码"本身
 * 是否可行（和 libphy 无关）。 */
__attribute__((section(".flash.text"), noinline))
u32 s3_win_flash_add(u32 a, u32 b)
{
    return a + b + 7u;
}

/* 叶子函数：不需要栈帧，编译器应该只生成 addi/retw（没有 entry）。
 * 用它区分"是不是 entry 指令在 IROM 里出问题"。 */
__attribute__((section(".flash.text"), noinline))
u32 s3_win_flash_leaf(u32 a)
{
    return a + 7u;
}

u32 s3_asm_flash_42(void);      /* 手写在 flash 段里的 movi+retw（无 entry） */

u32 s3_win_flash42_chain(void)
{
    return s3_asm_flash_42();
}

u32 s3_win_flash_leaf_chain(u32 a)
{
    return s3_win_flash_leaf(a);
}

/* IRAM 里的包装：由编译器负责跨到 flash（-mlongcalls 会生成 l32r+callx8） */
u32 s3_win_flash_chain(u32 a, u32 b)
{
    return s3_win_flash_add(a, b);
}

/* 12 个参数 → 编译器会用 call12；递归 8 层必然压到 _win_ovf12/_win_unf12。 */
u32 s3_win_deep12(u32 a, u32 b, u32 c, u32 d, u32 e, u32 f,
                  u32 g, u32 h, u32 i, u32 j, u32 k, u32 l)
{
    if (a == 0u) {
        return b + c + d + e + f + g + h + i + j + k + l;
    }
    return s3_win_deep12(a - 1u, b, c, d, e, f, g, h, i, j, k, l) + 1u;
}

/* 单参数入口，方便 call0 侧的桥调用 */
u32 s3_win_deep12_entry(u32 n)
{
    return s3_win_deep12(n, 1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u, 9u, 10u, 11u);
}

u32 s3_win_deep(u32 n)
{
    if (n == 0u) {
        return 1u;
    }
    return s3_win_deep(n - 1u) + 1u;
}

/* ---- ROM 控制台转发 ---------------------------------------------------
 * ROM 里的 s3_ets_printf 按 ROM 自己的配置输出（USB-Serial/JTAG 或 UART0），
 * 不依赖我们 port_init 里的 USB 初始化 —— 串口"坏掉"时这是最可靠的通道。
 * 注意 ROM 是 windowed ABI，必须从孤岛（windowed）里调，call0 直接调会跑飞。
 */
int s3_ets_printf(const char *fmt, ...);
/* ROM：0x40005c58，填 g_phyFuns 函数表（见 esp32s3.rom.ld） */
/* ROM 0x40005c58：返回 PHY 的函数表指针（调用者负责存进 g_phyFuns）；
 * 注意 ROM 是 windowed，返回值在 a10，本文件也是 windowed 编译，直接收就对。 */
u32 phy_get_romfuncs(void);
/* **正确的入口**：libphy.a 自己导出的 phy_get_romfunc_addr()（.text, 偏移 0x88）。
 * IDF 的 include/phy.h 写明："Initialize function pointer table in PHY library…
 * must be called before register_chipv7_phy"。ROM 里那个 phy_get_romfuncs()
 * 是另一回事（它填 ROM 内部的表，跟我们的 g_phyFuns 无关）。 */
void phy_get_romfunc_addr(void);
/* IDF 用它让 PHY 初始化时**不要抢走内部 USB PHY**（否则 USB-CDC 立刻掉枚举，
 * 串口和 esptool 一起失联，什么都看不到）。必须在 register_chipv7_phy 之前调用。 */
void phy_bbpll_en_usb(u32 enable);
void phy_wakeup_init(void);

void s3_win_log(const char *s)
{
    s3_ets_printf("%s", s);
}

void s3_win_trace(const char *s);

/* ---- 最小 PHY 初始化（M1） ------------------------------------------
 * register_chipv7_phy(init_data, cal_data, cal_mode) 是 libphy 的初始化主入口
 * （IDF 的 esp_phy_enable() 最终也是调它）。cal_mode: 0=部分校准 1=不校准 2=完整校准。
 * 校准数据先放内存（我们还没有 NVS 落盘）。
 */
typedef struct { u8 v[1904]; } phy_cal_data_t;      /* esp_phy_calibration_data_t */

#ifdef S3_WITH_LIBPHY
extern const u8 s3_phy_init_data[128];              /* port/s3/phy_init_data.c */
int register_chipv7_phy(const void *init_data, void *cal_data, int cal_mode);

static phy_cal_data_t g_phy_cal;

/* §1593：把本机 MAC 写进 PHY 校准数据的头 6 字节（IDF 的
 * `esp_phy_load_cal_and_init` 就这么做；校准只对同一 MAC 有效）。
 * 放 `.flash.text`，IRAM 侧只留一次调用。 */
__attribute__((section(".flash.text")))
void s3_phy_en_prep(void)
{
    phy_bbpll_en_usb(1u);   /* 文件级已有声明：void phy_bbpll_en_usb(u32) */
}

__attribute__((section(".flash.text")))
void s3_phy_cal_set_mac(void *cal)
{
    extern int ets_efuse_get_mac(void *out);
    u8 mac[6];
    u8 *c = (u8 *)cal;
    u32 i;
    for (i = 0u; i < 6u; i++) { mac[i] = 0u; }
    (void)ets_efuse_get_mac(mac);
    if (c != 0) {
        for (i = 0u; i < 6u; i++) { c[i] = mac[i]; }
    }
}



/* 校准模式：0 = PHY_RF_CAL_PARTIAL（上电后的常规路径，轻）
 *           2 = PHY_RF_CAL_FULL（首次/换环境用，耗时长、电流大） */
#ifndef S3_PHY_CAL_MODE
#define S3_PHY_CAL_MODE 2
/* §2706 ★★★★★ **与 IDF 首启动行为对齐**：
 * IDF 的 `esp_phy_load_cal_and_init()` 里
 *     err = esp_phy_load_cal_data_from_nvs(cal_data);
 *     if (err != ESP_OK) { calibration_mode = PHY_RF_CAL_FULL; }
 * 也就是说**没有已存校准数据时用 FULL**。我们没有 NVS，
 * 所以正确的等价物是 FULL(2) 而不是 PARTIAL(0)。
 * （实测两者都返回 `rc=1`=ESP_CAL_DATA_CHECK_FAIL，IDF 首次启动也是 1，
 *   所以 rc=1 不是故障。） */
#endif

/* IDF 在 register_chipv7_phy() 之前必须先给 modem 开时钟（见 esp_phy/src/phy_init.c
 * 的 esp_phy_enable：esp_phy_common_clock_enable() + phy_module_enable()）。
 * S3 上就是往 SYSCON_WIFI_CLK_EN(0x60026014) 塞两组位：
 *   WIFI_BT_COMMON = 0x78078F   （WiFi/BLE 共用时钟）
 *   PHY_EN         = 0x400000   （PHY 校准模块时钟）
 *   CLK_320M_OEN   = 0x40       （320MHz 时钟输出使能，见 §608/§610）
 * 没有这些时钟，库里的轮询会永远等下去 —— 实测就是"卡死"。
 *
 * §610 关键修复：IDF 运行时 WIFI_CLK_EN=0xff87d850，bit6(0x40) 是置位的；
 * 我们此前只 OR 了 0x78078F|0x400000，得到 0xfffce7bf —— bit6 始终是 0。
 * JTAG 在 hal_init 处二分证明：只要补上 bit6（0xfffce7ff），hal_init 写的
 * d14 kick 就立刻被硬件应答（d14=1）；缺 bit6 时整块 0x60033xxx MAC 寄存器
 * 写入被静默丢弃，扫描 0 AP、关联超时。这个 320M 时钟正是 MAC 硬件的门控。 */
static void s3_win_phy_clock_enable(void)
{
    volatile u32 *clk = (volatile u32 *)0x60026014u;

#ifdef S3_SKIP_WIFI_CLK_INIT
    /* §527：经 IDF 二级 bootloader 启动时，WIFI_CLK_EN 已被配成
     * 0xff87d850；我们原来的 OR 会把它改成 0xfffce7bf，可能破坏 RF 状态。 */
    return;
#endif
    *clk = *clk | 0x78078Fu;
    *clk = *clk | 0x400000u;
    *clk = *clk | 0x40u;              /* §610: SYSCON_CLK_320M_OEN */
    /* §2572 ★★★★★★★ **补上 bit11 = SYSTEM_BT_BASEBAND_EN。**
     *
     * 依据（IDF 源码，不是快照猜测）：
     *   components/esp_phy/esp32s3/include/phy_init_deps.h:9
     *       #define PHY_INIT_MODEM_CLOCK_REQUIRED_BITS 0x788F8F
     *   components/esp_phy/src/phy_init.c:338
     *       assert(phy_module_has_clock_bits(PHY_INIT_MODEM_CLOCK_REQUIRED_BITS));
     *
     * 我们的值：0xFFFCE030 | 0x78078F | 0x400000 | 0x40 = 0xFFFCE7FF
     * 而  0xFFFCE7FF & 0x788F8F = 0x78878F   ← **正好缺 bit11**
     *
     * 0x788F8F = 0x78078F(共用时钟) | 0x400000(PHY) | 0x8000(RNG) | 0x800(BT baseband)
     * 前两组 IDF 自己写；0x8000 复位默认已是 1；
     * **bit11 在 IDF 上由二级 bootloader 留下，我们是 esptool 直接启动 ⇒ 从来没有过。**
     *
     * S3 是 combo PHY，WiFi/BT 共享 BB 数据通路 ——
     * "MAC 全部正常、RX 一个真信标都收不到"与之吻合。 */
    *clk = *clk | 0x800u;
}

/* PHY 初始化会动内部 USB PHY（IDF 里由 phy_bbpll_en_usb 之类处理），
 * 结果是我们的 USB-Serial/JTAG 掉枚举 —— 串口/esptool 全没了（实测）。
 * 调用返回后把 USB PHY 重新抢回来。 */
static void s3_win_usb_reclaim(void)
{
    volatile u32 *rtc_usb = (volatile u32 *)0x60008120u;   /* RTC_CNTL_USB_CONF */

    *rtc_usb = (*rtc_usb & ~(1u << 19)) | (1u << 20);      /* USJ 抢回 PHY */
    *(volatile u32 *)0x600C001Cu |= (1u << 10);            /* PERIP_CLK_EN1: USB device */
    *(volatile u32 *)0x600C0024u &= ~(1u << 10);           /* PERIP_RST_EN1: 解除复位 */
    *(volatile u32 *)0x60038018u &= ~(1u << 16);           /* USB_JTAG_CONF0: 清 disconnect */
    *(volatile u32 *)0x60038018u |= (1u << 14);            /*               置 pullup */
}

/* 分步诊断：逐步执行 PHY 初始化的前置动作，每步都返回，方便用串口/信标
 * 定位"到底哪一步开始卡"。step 含义见 tests/t_s3_phy.c6。
 * 返回：0 成功；否则是失败的步骤号。
 * 另外把 g_phyFuns 的内容也暴露出去（step 2 用它确认 ROM 真的填了表）。 */
extern volatile u32 g_phyFuns;

u32 s3_win_phy_funcs_word(void)
{
    return g_phyFuns;
}

/* 调 no-op 返回，专门拿 phy_get_romfuncs() 的返回值（有些实现会返回表指针） */
u32 s3_win_phy_romfuncs_ret(void)
{
    return phy_get_romfuncs();
}

/* 在 ROM 数据区里找 PHY 函数表：
 * 特征 —— 某个 4 字节位置存着指向 DRAM 的指针 V，而 *(V + 0x204) 是一个
 * ROM 代码地址（0x4000_0000..0x400F_FFFF）。register_chipv7_phy 正是
 * 用 l32i a5, [表+0x204]; callx8 a5 起手，所以这个特征很强。 */
u32 s3_win_find_phytab(void)
{
    /* ROM 数据区：esp32s3.rom.ld 里有 phy_param_rom = 0x3fcef81c，
     * 说明 0x3FCEF000 往上这块是 ROM 自己的数据结构区（映射好的）。
     * 0x3FC88000..0x3FCA0000 反而没映射，去读会 LoadStoreError。 */
    u32 a = 0x3FCEF000u;

    while (a < 0x3FD00000u) {
        u32 v = *(volatile u32 *)a;

        /* 只在**确定映射的 DRAM** 里解引用，否则会 LoadStoreError（踩过） */
        if (v >= 0x3FC88000u && v < 0x3FCF0000u) {
            u32 e = *(volatile u32 *)(v + 0x204u);

            if (e >= 0x40000000u && e < 0x40100000u) {
                return v;
            }
        }
        a = a + 4u;
    }
    return 0u;
}

/* 在 [start,end) 里 4 字节步进扫描，把值落在 0x3FC00000..0x3FD00000（ROM 数据区）
 * 的**地址**收集出来（这些就是"某处存着指向 DRAM 的指针"，很可能就是函数表）。 */
u32 s3_win_scan_dram(u32 start, u32 end, u32 *out, u32 max)
{
    u32 a = start;
    u32 n = 0;

    while (a < end && n < max) {
        u32 v = *(volatile u32 *)a;

        if (v >= 0x3FC00000u && v < 0x3FD00000u) {
            out[n] = a;
            n = n + 1u;
        }
        a = a + 4u;
    }
    return n;
}

/* IDF 的 esp_wifi_bt_power_domain_on() 等价物 —— **必须在 PHY 初始化之前**：
 *   1) 解除 WiFi 掉电：RTC_CNTL_DIG_PWC.WIFI_FORCE_PD(bit17) = 0
 *   2) 打开 WiFi/BT 共用时钟 + PHY 校准时钟（SYSCON_WIFI_CLK_EN）
 *   3) 给 modem 打一次复位脉冲：SYSCON_WIFI_RST_EN 的 MODEM_RESET_FIELD_WHEN_PU
 *      = bits 0,1,2,3,4,9,11,13 = 0x2A1F
 *   4) 解除隔离：RTC_CNTL_DIG_ISO.WIFI_FORCE_ISO(bit28) = 0
 * 没有这些，PHY 里的寄存器读回来全是垃圾 —— 实测表现就是程序跑到奇怪的地方
 * （IllegalInstruction，PC 落在指令中间，而且随校准模式漂移）。
 */
static void s3_win_phy_clock_enable(void);

#ifdef S3_RTC_PRE
/* §2605 ★★★★★★★ **在 PHY 初始化之前把 RTC_CNTL 的时钟源寄存器设成 IDF 的值。**
 *
 * §2604 的决定性发现：RX 数字链路完好，但模拟侧送来的是噪声
 * ⇒ 模拟前端没有有效信号，最可能是**本振/时钟源配置不对**。
 *
 * 同锚点差分显示 `0x60008000` (OPTIONS0) 差异最大：
 *   IDF  = 0x1C008080   （时钟源/晶振配置）
 *   我们 = 0x7F83FA8F
 *
 * §2597 曾在**运行时**把这几个寄存器写成 IDF 的值 —— 无效，
 * 因为 PHY 的模拟标定（`rf_init` → `bb_init`）**在此之前**就已经用旧值算完了。
 *
 * **这次在 `register_chipv7_phy()` 之前写。** */
__attribute__((section(".flash.text"), noinline))
void s3_rtc_pre_set(void)
{
    *(volatile u32 *)(void *)0x60008000u = 0x1C008080u;  /* OPTIONS0 */
    *(volatile u32 *)(void *)0x60008034u = 0x00400000u;
    *(volatile u32 *)(void *)0x60008040u = 0x00000200u;
}
#endif

#ifdef S3_MAC_IN_PHY
/* §2587 **把 MAC 写进硬件寄存器 0x60033000/04**（体量放 flash，IRAM 余量≈0）。 */
__attribute__((section(".flash.text"), noinline))
void s3_mac_hw_set(void)
{
    *(volatile u32 *)(void *)0x60033000u = 0xECA28DCCu;
    *(volatile u32 *)(void *)0x60033004u = 0x0000C499u;
}
#endif

#ifdef S3_RTC98
/* §2588 ★★★★★★★ **按 IDF 同锚点快照补 `0x60008098`。**
 * 同锚点差分（41 项 RTC_CNTL 逐项比对）：
 *   0x60008098 : IDF = 0x4007EE00   我们 = **0**
 *   0x60008090 (DIG_PWC) / 0x60008094 (DIG_ISO) : 两边一致
 * 其余 35 项一致 ⇒ **这是我们全 0、IDF 有值的唯一一处**，
 * 且位于 RTC_CNTL 的模拟/偏置控制区，很可能与 RF 前端上电相关。 */
__attribute__((section(".flash.text"), noinline))
void s3_rtc98_set(void)
{
    *(volatile u32 *)(void *)0x60008098u = 0x4007EE00u;
}
#endif

#ifdef S3_R2C_FIX
/* §2621 ★★★★★★★★★ **把 PHY 内部 I2C（block 0x63）的 3 个寄存器对齐到 IDF 的值。**
 *
 * IDF（同板、能正常关联）与 c6LOS 的 regi2c 实测对比：
 *   blk 0x63: IDF = 17 f3 00 31 91 11 ...
 *             c6LOS = 17 f3 00 30 BB BB ...
 *   blk 0x66: 两边完全一致
 *
 * ⇒ **差异就在 block 0x63 的 reg 3/4/5**，这正是 PHY 的模拟配置区。 */
__attribute__((section(".flash.text"), noinline))
void s3_r2c_fix(void)
{
    extern void rom_i2c_writeReg(unsigned char, unsigned char, unsigned char, unsigned char);
    extern volatile u32 g_s3_r2c_wr[4];
    extern unsigned char rom_i2c_readReg(unsigned char, unsigned char, unsigned char);
    rom_i2c_writeReg(0x63u, 0u, 3u, 0x31u);
    rom_i2c_writeReg(0x63u, 0u, 4u, 0x91u);
    rom_i2c_writeReg(0x63u, 0u, 5u, 0x11u);
    g_s3_r2c_wr[0] = (u32)rom_i2c_readReg(0x63u, 0u, 3u);
    g_s3_r2c_wr[1] = (u32)rom_i2c_readReg(0x63u, 0u, 4u);
    g_s3_r2c_wr[2] = (u32)rom_i2c_readReg(0x63u, 0u, 5u);
    g_s3_r2c_wr[3] = 0xA5A5A5A5u;   /* 标记：写入+回读确实执行过 */
}
#endif

#ifdef S3_REGI2C_SNAP
/* §2620 ★★★★★★★★ **读 PHY 内部 I2C（regi2c）寄存器** —— 唯一能触及模拟侧的手段。
 * 签名: uint8_t rom_i2c_readReg(uint8_t block, uint8_t host_id, uint8_t reg_add)
 *
 * §4420 ★★★★★★★★★★★ **全量版本（本轮 P0 交付）**。修正两处旧错误：
 *
 *  1) **host_id 一直是错的。** ROM 的 `rom_get_i2c_hostid(block)`（反汇编
 *     esp32s3_rev0_rom.elf @0x400354bc）规则是：
 *         block-0x62 <= 2  ⇒ host_id = 1   （即 0x62/0x63/0x64）
 *         其它             ⇒ host_id = 0
 *     并改写 ANA_CONFIG2(0x6000E048) 的 [4:20] 做路由。
 *     旧快照对所有块传 host 0 ⇒ **0x62/0x63/0x64 读的是错宿主**，
 *     所以"0x63 只有 IDF 有值 / reg3/4/5 不同"这条历史结论不可信。
 *     现在按 ROM 规则选 host，扫全部 0x60..0x6F（PHY 库实际用到的块：
 *     0x61/62/63/64/65/66/67/69/6A/6B/6D，见 phy_i2c.o / phy_hw_freq.o /
 *     phy_rfpll.o / phy_feature.o 的调用点扫描）。
 *
 *  2) **不只读快照，还要证明写路径真的跑过。** 库对模拟总线的写都经过
 *     g_phyFuns[0x190]（4 参写）与 g_phyFuns[0x198]（6 参掩码写）
 *     （ROM 里 `rom_i2c_writeReg` 尾调 funs[0x18c]；库自己调 0x190/0x198）。
 *     把这两个槽换成计数包装，原指针照调；指针不在 ROM 段
 *     （0x40000000..0x4007FFFF）时**完全不动表**。
 *     ⇒ 回答 "`bias_reg_set`(PA bias, blk 0x6A) / `phy_i2c_init2`(0x67/0x62) /
 *     `ram_set_txcap_reg`(0x6B) 到底执行了没有"。
 *
 * 判据：同一状态连读两遍一致（`rep=` 为 0）。 */
#define R2C_NB 16u          /* 块 0x60..0x6F */
#define R2C_NR 0x20u        /* 寄存器 0x00..0x1F */

__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_hf[] = "[i2c] hk=%u tab=%08x p190=%08x p198=%08x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_bf[] =
    "[i2c] b%02x %02x%02x%02x%02x%02x%02x%02x%02x"
    " %02x%02x%02x%02x%02x%02x%02x%02x"
    " %02x%02x%02x%02x%02x%02x%02x%02x"
    " %02x%02x%02x%02x%02x%02x%02x%02x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_rf[] = "[i2c] rep=%04x n=%u\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_wf[] = "[i2c] wr %u %u %u %u %u %u %u %u\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_lf[] =
    "[i2c] lw %02x:%02x=%02x %02x:%02x=%02x %02x:%02x=%02x %02x:%02x=%02x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_ef[] = "[i2c] e%02u %02x.%x.%02x=%02x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_mf[] =
    "[i2c] mst 000=%08x 004=%08x 040=%08x 044=%08x 048=%08x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_pf[] =
    "[i2c] pp 120=%02x e5=%02x 98=%02x 1f2=%02x 1f3=%02x 1f4=%02x"
    " 20d=%02x 16f=%02x%02x%02x\n";
__attribute__((section(".flash.rodata"), used))
static const char s3_r2c_ff[] =
    "[i2c] fe bd=%02x%02x%02x%02x%02x%02x%02x%02x"
    " %02x%02x%02x%02x%02x%02x%02x%02x %02x%02x%02x%02x\n";

__attribute__((section(".bss"))) static unsigned char s_r2c_v[R2C_NB][R2C_NR];
__attribute__((section(".bss"))) static unsigned char s_r2c_ok;
__attribute__((section(".bss"))) static unsigned s_r2c_wr[R2C_NB];
__attribute__((section(".bss"))) static unsigned s_r2c_lw[R2C_NB];
__attribute__((section(".bss"))) static unsigned s_r2c_lv[R2C_NB];
__attribute__((section(".bss"))) static unsigned s_r2c_ev[32];
__attribute__((section(".bss"))) static unsigned s_r2c_evn;
__attribute__((section(".bss"))) static unsigned s_r2c_ow;
__attribute__((section(".bss"))) static unsigned s_r2c_om;
__attribute__((section(".bss"))) static unsigned s_r2c_hook;
__attribute__((section(".bss"))) static unsigned s_r2c_done;

static void s3_r2c_note(u32 b, u32 h, u32 r, u32 v)
{
    if (b >= 0x60u && b < 0x70u) {
        s_r2c_wr[b - 0x60u]++;
        s_r2c_lw[b - 0x60u] = r;
        s_r2c_lv[b - 0x60u] = v;
    }
    s_r2c_ev[s_r2c_evn & 31u] = (b << 24) | (h << 16) | (r << 8) | v;
    s_r2c_evn++;
}

__attribute__((section(".flash.text"), noinline))
static void s3_r2c_ww(unsigned char b, unsigned char h, unsigned char r, unsigned char d)
{
    s3_r2c_note(b, h, r, d);
    ((void (*)(unsigned char, unsigned char, unsigned char, unsigned char))
     s_r2c_ow)(b, h, r, d);
}

__attribute__((section(".flash.text"), noinline))
static void s3_r2c_wm(unsigned char b, unsigned char h, unsigned char r,
                      unsigned char msb, unsigned char lsb, unsigned char d)
{
    s3_r2c_note(b, h, r, d);
    ((void (*)(unsigned char, unsigned char, unsigned char, unsigned char,
               unsigned char, unsigned char))s_r2c_om)(b, h, r, msb, lsb, d);
}

/* 在 g_phyFuns 填好之后、register_chipv7_phy 之前调用（幂等）。 */
void s3_i2c_hook(void)
{
    unsigned *t;
    unsigned p1, p2;
    if (s_r2c_hook != 0u || g_phyFuns == 0u) {
        return;
    }
    t = (unsigned *)(void *)g_phyFuns;
    p1 = t[0x190u / 4u];
    p2 = t[0x198u / 4u];
    s3_ets_printf(s3_r2c_hf, 0u, (unsigned)g_phyFuns, p1, p2);
    /* 只接 ROM 段里的指针；越界就**完全不动表**（宁可不采也不改行为）。 */
    if (p1 < 0x40000000u || p1 >= 0x40080000u) {
        return;
    }
    if (p2 < 0x40000000u || p2 >= 0x40080000u) {
        return;
    }
    s_r2c_ow = p1;
    s_r2c_om = p2;
    t[0x190u / 4u] = (unsigned)s3_r2c_ww;
    t[0x198u / 4u] = (unsigned)s3_r2c_wm;
    s_r2c_hook = 1u;
}

/* 扫描一遍全部块；返回与上一遍不一致的块掩码（第一遍返回 0）。 */
__attribute__((section(".flash.text"), noinline))
static u32 s3_r2c_scan(void)
{
    extern unsigned char rom_i2c_readReg(unsigned char, unsigned char, unsigned char);
    u32 b, r, bad = 0u;
    for (b = 0u; b < R2C_NB; b++) {
        unsigned char blk = (unsigned char)(0x60u + b);
        unsigned char host = ((blk >= 0x62u && blk <= 0x64u) ? 1u : 0u);
        for (r = 0u; r < R2C_NR; r++) {
            unsigned char v = rom_i2c_readReg(blk, host, (unsigned char)r);
            if (s_r2c_ok == 0u) {
                s_r2c_v[b][r] = v;
            } else if (s_r2c_v[b][r] != v) {
                bad |= (1u << b);
            }
        }
    }
    s_r2c_ok = 1u;
    return bad;
}

/* 保留旧符号（gdb 脚本仍在用），行为不变：6 块 × 16 + host 维度。 */
__attribute__((section(".flash.text"), noinline))
void s3_regi2c_snap(void)
{
    extern volatile u32 g_s3_r2c[6][16];
    extern unsigned char rom_i2c_readReg(unsigned char, unsigned char, unsigned char);
    static const unsigned char blk[6] = { 0x63u, 0x66u, 0x06u, 0x00u, 0x60u, 0x05u };
    extern volatile u32 g_s3_r2c_h[4][6];
    u32 b, r, h;
    for (b = 0u; b < 6u; b++) {
        for (r = 0u; r < 16u; r++) {
            g_s3_r2c[b][r] = (u32)rom_i2c_readReg(blk[b], 0u, (unsigned char)r);
        }
    }
    for (h = 0u; h < 4u; h++) {
        for (r = 0u; r < 6u; r++) {
            g_s3_r2c_h[h][r] = (u32)rom_i2c_readReg(0x63u, (unsigned char)h, (unsigned char)r);
        }
    }
}

/* 全量取证：扫两遍（一致性）+ 块表 + 写计数 + 事件环 + 主控 MMIO。 */
__attribute__((section(".flash.text"), noinline))
void s3_i2c_dump(void)
{
    extern unsigned char phy_param[];
    u32 b, bad;
    if (s_r2c_done != 0u) {
        return;
    }
    s_r2c_done = 1u;
    s_r2c_ok = 0u;
    (void)s3_r2c_scan();
    for (b = 0u; b < R2C_NB; b++) {
        s3_ets_printf(s3_r2c_bf, 0x60u + b,
            (u32)s_r2c_v[b][0x00], (u32)s_r2c_v[b][0x01],
            (u32)s_r2c_v[b][0x02], (u32)s_r2c_v[b][0x03],
            (u32)s_r2c_v[b][0x04], (u32)s_r2c_v[b][0x05],
            (u32)s_r2c_v[b][0x06], (u32)s_r2c_v[b][0x07],
            (u32)s_r2c_v[b][0x08], (u32)s_r2c_v[b][0x09],
            (u32)s_r2c_v[b][0x0A], (u32)s_r2c_v[b][0x0B],
            (u32)s_r2c_v[b][0x0C], (u32)s_r2c_v[b][0x0D],
            (u32)s_r2c_v[b][0x0E], (u32)s_r2c_v[b][0x0F],
            (u32)s_r2c_v[b][0x10], (u32)s_r2c_v[b][0x11],
            (u32)s_r2c_v[b][0x12], (u32)s_r2c_v[b][0x13],
            (u32)s_r2c_v[b][0x14], (u32)s_r2c_v[b][0x15],
            (u32)s_r2c_v[b][0x16], (u32)s_r2c_v[b][0x17],
            (u32)s_r2c_v[b][0x18], (u32)s_r2c_v[b][0x19],
            (u32)s_r2c_v[b][0x1A], (u32)s_r2c_v[b][0x1B],
            (u32)s_r2c_v[b][0x1C], (u32)s_r2c_v[b][0x1D],
            (u32)s_r2c_v[b][0x1E], (u32)s_r2c_v[b][0x1F]);
    }
    bad = s3_r2c_scan();          /* 第二遍：一致性 */
    s3_ets_printf(s3_r2c_rf, bad, s_r2c_evn);
    for (b = 0u; b < R2C_NB; b += 8u) {
        s3_ets_printf(s3_r2c_wf, s_r2c_wr[b], s_r2c_wr[b + 1u],
                      s_r2c_wr[b + 2u], s_r2c_wr[b + 3u],
                      s_r2c_wr[b + 4u], s_r2c_wr[b + 5u],
                      s_r2c_wr[b + 6u], s_r2c_wr[b + 7u]);
    }
    for (b = 0u; b < R2C_NB; b += 4u) {
        s3_ets_printf(s3_r2c_lf,
            (u32)(0x60u + b), s_r2c_lw[b], s_r2c_lv[b],
            (u32)(0x60u + b + 1u), s_r2c_lw[b + 1u], s_r2c_lv[b + 1u],
            (u32)(0x60u + b + 2u), s_r2c_lw[b + 2u], s_r2c_lv[b + 2u],
            (u32)(0x60u + b + 3u), s_r2c_lw[b + 3u], s_r2c_lv[b + 3u]);
    }
    for (b = 0u; b < 16u; b++) {
        u32 i = (s_r2c_evn - 16u + b) & 31u;
        u32 e = s_r2c_ev[i];
        s3_ets_printf(s3_r2c_ef, b, (e >> 24) & 0xFFu, (e >> 16) & 0xFu,
                      (e >> 8) & 0xFFu, e & 0xFFu);
    }
    s3_ets_printf(s3_r2c_mf,
        (unsigned)*(volatile u32 *)(void *)0x6000E000u,
        (unsigned)*(volatile u32 *)(void *)0x6000E004u,
        (unsigned)*(volatile u32 *)(void *)0x6000E040u,
        (unsigned)*(volatile u32 *)(void *)0x6000E044u,
        (unsigned)*(volatile u32 *)(void *)0x6000E048u);
    s3_ets_printf(s3_r2c_pf,
        (u32)phy_param[0x120], (u32)phy_param[0xE5], (u32)phy_param[0x98],
        (u32)phy_param[0x1F2], (u32)phy_param[0x1F3], (u32)phy_param[0x1F4],
        (u32)phy_param[0x20D], (u32)phy_param[0x16F], (u32)phy_param[0x170],
        (u32)phy_param[0x171]);
    s3_ets_printf(s3_r2c_ff,
        (u32)phy_param[0xBD], (u32)phy_param[0xBE], (u32)phy_param[0xBF],
        (u32)phy_param[0xC0], (u32)phy_param[0xC1], (u32)phy_param[0xC2],
        (u32)phy_param[0xC3], (u32)phy_param[0xC4], (u32)phy_param[0xC5],
        (u32)phy_param[0xC6], (u32)phy_param[0xC7], (u32)phy_param[0xC8],
        (u32)phy_param[0xC9], (u32)phy_param[0xCA], (u32)phy_param[0xCB],
        (u32)phy_param[0xCC], (u32)phy_param[0xCD], (u32)phy_param[0xCE],
        (u32)phy_param[0xCF], (u32)phy_param[0xD0]);
}
#endif

#ifdef S3_SNAP_PHY
/* §2586 ★★★★★ **在 `register_chipv7_phy()` 返回点做寄存器快照。**
 *
 * 与 IDF 侧插桩（子 agent 4，`tools/ref/idf_https/main/https.c`，
 * 锚点 = STA_START 入口、`esp_wifi_connect()` 之前）对齐，
 * 用来做**同锚点差分**（此前所有"跨相位快照"都导致过误判）。
 *
 * 19 项：0x60026000..0x60026020（9）、0x60033000..0x60033020（9）、
 * 外加 0x6002600C 已在其中。 */
__attribute__((section(".flash.text"), noinline))
void s3_snap_phy(void)
{
    extern volatile u32 g_s3_snap_a[9], g_s3_snap_b[9];
    volatile u32 *a = (volatile u32 *)(void *)0x60026000u;
    volatile u32 *b = (volatile u32 *)(void *)0x60033000u;
    u32 i;
    for (i = 0u; i < 9u; i++) { g_s3_snap_a[i] = a[i]; }
    for (i = 0u; i < 9u; i++) { g_s3_snap_b[i] = b[i]; }
#ifdef S3_REGI2C_SNAP
    { extern void s3_regi2c_snap(void); s3_regi2c_snap(); }
#endif
}
#endif

#ifdef S3_PHY_RST_TIMING
/* §2573 IDF `phy_module_disable()`：PHY 初始化完成后重新 assert BT 复位位。 */
__attribute__((section(".flash.text"), noinline))
void s3_phy_rst_restore(void)
{
    volatile u32 *rr = (volatile u32 *)(void *)0x60026018u;
    *rr = *rr | 0x3E08u;
}
#endif

static void s3_win_phy_power_on(void)
{
    volatile u32 *pwc = (volatile u32 *)0x60008090u;   /* RTC_CNTL_DIG_PWC */
    volatile u32 *iso = (volatile u32 *)0x60008094u;   /* RTC_CNTL_DIG_ISO */
    volatile u32 *rst = (volatile u32 *)0x60026018u;   /* SYSCON_WIFI_RST_EN */
    volatile u32 k = 0;

    *pwc = *pwc & ~(1u << 17);              /* 解除 WiFi 掉电 */
    while (k < 400u) { k = k + 1u; }        /* ~10us @40MHz */
    s3_win_phy_clock_enable();              /* 打开 modem 时钟 */
    /* §703: IDF 的 esp_phy_enable() 只在 phy_get_modem_flag()==0（首次 enable）
     * 时做模块上电/复位，后续 enable 只调 phy_wakeup_init()+phy_track_pll()。
     * 我们以前每次 _phy_enable 回调都重发这次 modem 复位脉冲 —— 真板日志里
     * hal_init 之后（line 130 setintr / line 142 d14=1）又来两次回调
     * （line 148、164，后者正是 scan start），每次都 assert SYSCON_WIFI_RST_EN，
     * 把 hal_init 刚写好的 MAC 寄存器全部清零（JTAG 实测 d14=1→0、
     * 0x60033120=0x23006→0），于是扫描收不到任何 AP、关联超时。
     * 复位脉冲只发一次，与 IDF 语义一致。 */
    {
        static u32 s_modem_reset_done = 0u;
        if (s_modem_reset_done == 0u) {
            *rst = *rst | 0x2A1Fu;          /* modem 复位：assert */
            *rst = *rst & ~0x2A1Fu;         /* modem 复位：release */
            s_modem_reset_done = 1u;
        }
    }
    *iso = *iso & ~(1u << 28);              /* 解除隔离 */
#ifdef S3_WIFI_RST_EN
    /* §2245 ★★★★★ **对齐 IDF 运行时的 SYSCON_WIFI_RST_EN。**
     *
     * 端口自己的注释记着"参照工程运行时 0x60026018 = 0x3e08"，
     * 而我们这里做完脉冲后**清成 0**（真板读回确认）。
     * 若这些位是"解除复位"语义，清 0 就等于把所有 WiFi 子模块
     * 一直按在复位里 —— MAC 表现在为 0、事件寄存器恒 0 全都说得通。
     * 这里补上 IDF 的那个值。 */
#ifdef S3_PHY_RST_TIMING
    /* §2573 ★★★★★ **按 IDF 的时序：PHY 初始化期间这些位必须是 0。**
     * IDF periph_ctrl.c: phy_module_enable() 清 0x3E08（初始化前），
     *                    phy_module_disable() 置回（初始化后）。
     * 端口原来是在 register_chipv7_phy 之前就 |= 0x3E08，
     * 等于把 BT BB/MAC 一直按在复位里做初始化 —— IDF 从不这样。
     * 0x3E08 = BTBB_RST|RW_BTMAC|RW_BTLP|RW_BTMAC_REG|RW_BTLP_REG|BTBB_REG */
    *rst = *rst & ~0x3E08u;
#else
    *rst = *rst | 0x3E08u;
#endif
#endif
    /* §288：BBPLL 上电。IDF 的二级 bootloader 在 rtc_clk_init() 里会调
     * clk_ll_bbpll_enable()，把 RTC_CNTL_OPTIONS0 的三个 FORCE_PD 清掉：
     *   BB_I2C_FORCE_PD = BIT(6)、BBPLL_I2C_FORCE_PD = BIT(8)、BBPLL_FORCE_PD = BIT(10)
     * 我们镜像没有二级 bootloader，这个一直没人做 —— 而 WiFi MAC/BB 的时钟就是
     * 从 BBPLL 分出来的（正是 §285 里恒 0 的那个计数器）。 */
    *(volatile u32 *)0x60008000u &= ~((1u << 6) | (1u << 8) | (1u << 10));
    k = 0;
    while (k < 400u) { k = k + 1u; }
}

int s3_win_phy_step(int step)
{
    s3_win_phy_power_on();
    if (step <= 1) {
        return 0;
    }
    {
        /* 把 ROM 返回的函数表指针存进 g_phyFuns —— 这正是 register_chipv7_phy
         * 一上来就要用的那张表。S3 的 ROM 不导出 g_phyFuns 符号（S2 才导出），
         * 所以必须自己接上。 */
        u32 tab = 0;

        (void)tab;
        /* ① 让 PHY 知道 USB 也在用内部 PHY（IDF 的 CONFIG_ESP_PHY_ENABLE_USB 等价物） */
        phy_bbpll_en_usb(1u);
        /* ② 初始化 PHY 库自己的函数指针表（g_phyFuns）——必须在 register_chipv7_phy 之前 */
        phy_get_romfunc_addr();
    }
    if (step <= 2) {
        return 0;
    }
    if (g_phyFuns == 0u) {
        return 0x100 + 2;          /* 表没填上 */
    }
    if (step <= 3) {
        return 0;
    }
    if (step <= 4) {
        return 0;
    }
    /* §1593 ★★★★★ **IDF 会先把本机 MAC 写进校准数据**：
     * `esp_phy_load_cal_and_init()` 里
     *     cal_data = calloc(...); esp_efuse_mac_get_default(sta_mac);
     *     memcpy(cal_data->mac, sta_mac, 6);
     * 而 `esp_phy_calibration_data_t` 的第一个字段就是 `u8 mac[6]`，
     * 且 IDF 文档明确写着"校准数据只对**同一 MAC** 的芯片有效"。
     * 我们的 `g_phy_cal` 是 BSS（全 0）⇒ MAC 全 0 ⇒ 校准校验必然失败
     * （真板 `register_chipv7_phy rc=1` 正是 ESP_CAL_DATA_CHECK_FAIL）。
     * 这里用 ROM 的 `ets_efuse_get_mac` 读出 MAC 并写进去。 */
    {
        extern void s3_phy_cal_set_mac(void *cal);
        extern void s3_phy_en_prep(void);
        s3_phy_cal_set_mac((void *)&g_phy_cal);
        /* §1595 ★ IDF 在 `esp_phy_load_cal_and_init()` 里、校准之前还有两步：
         *   `phy_bbpll_en_usb(true)`（CONFIG_ESP_PHY_ENABLE_USB=1 时）
         *   `esp_phy_get_init_data()` 取 init data（我们已用等价常量表）
         * 前者我们从来没做。放 flash 助手里调用。 */
        s3_phy_en_prep();
    }
#ifdef S3_CAL_TWICE
    {   /* §2711 ★★★★★ **先做 FULL 校准产生系数，再用这套系数做第二次。**
         * IDF 的流程是：FULL 校准 → 把 `cal_data` 存进 NVS →
         * **下次启动**加载并校验 → PARTIAL 复用。
         * 我们既没存也没复用，`g_phy_cal` 每次都是全 0 ⇒
         * `register_chipv7_phy` 永远返回 1(CHECK_FAIL) ⇒
         * PHY 一直在"没有有效校准系数"的状态下工作。
         * 这里改成：第一次 FULL 校准后 `g_phy_cal` 已被填好，
         * 立刻用它做第二次（等价于 IDF 的下一次启动）。 */
        extern int s3_ets_printf(const char *, ...);
        int r1 = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, 2 /* FULL */);
        int r2 = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, 0 /* PARTIAL */);
        s3_ets_printf("[phy] CAL-TWICE FULL rc=%d PARTIAL rc=%d\n", r1, r2);
        return r2;
    }
#else
    return register_chipv7_phy(s3_phy_init_data, &g_phy_cal, S3_PHY_CAL_MODE);
#endif
}

/* 给 OSI 的 `_phy_enable` 槽位（slot 53）用：IDF 的 esp_adapter.c 里就是
 * `._phy_enable = esp_phy_enable_wrapper`（→ esp_phy_enable(PHY_MODEM_WIFI)），
 * 也就是说**PHY 使能是 WiFi 库自己在合适的时机回调我们的**，而不是我们提前手动做。
 * 详见 docs/wifi-plan.md §228。 */
int s3_win_phy_enable(void);     /* 定义在下面 */

int s3_win_phy_enable_hook(void)
{
    s3_ets_printf("[phy] OSI _phy_enable 回调进入\n");
    return s3_win_phy_enable();
}

#ifdef S3_CAL_TWICE
/* §4400 ★★★★★ **PARTIAL 校准成功后的 phy_param 现场（P0 判据）。**
 *
 * CAL-TWICE 的第二遍（PARTIAL, mode=0）只有在 `g_phy_cal` 已被第一遍
 * FULL 填好、且校验通过时才会返回 0。此前的所有实验都停在 rc=1
 * （`ESP_CAL_DATA_CHECK_FAIL`），`phy_param` 是"没有有效校准系数"下的
 * init 结果；这里要在**有效校准**下重新采一次，和
 * `docs/PHY-DIFF-IDF-vs-C6LOS.md` 的 IDF 活跃态基线逐字节对照。
 *
 * 只打 `0x16F..0x17A`（文档记录为 ±1 抖动区）+ 库的信道字节
 * `0x1F2/0x1F3/0x1F4`，避免多参数 varargs（ROM ets_printf 的 windowed
 * 调用约定下参数越少越稳）。函数体与格式串都放 flash
 * （IRAM 余量按 §3400 已接近 0）。 */
__attribute__((section(".flash.rodata"), used))
static const char s3_cal2f[] =
    "[cal2] p=%08x %08x %08x ch=%02x bw=%02x i4=%02x\n";

__attribute__((section(".flash.text"), noinline))
void s3_cal_dump(void)
{
    extern unsigned char phy_param[];
    extern int s3_ets_printf(const char *, ...);
    const unsigned char *p = (const unsigned char *)phy_param;
    u32 w0 = (u32)p[0x16Fu] | ((u32)p[0x170u] << 8)
           | ((u32)p[0x171u] << 16) | ((u32)p[0x172u] << 24);
    u32 w1 = (u32)p[0x173u] | ((u32)p[0x174u] << 8)
           | ((u32)p[0x175u] << 16) | ((u32)p[0x176u] << 24);
    u32 w2 = (u32)p[0x177u] | ((u32)p[0x178u] << 8)
           | ((u32)p[0x179u] << 16) | ((u32)p[0x17Au] << 24);

    s3_ets_printf(s3_cal2f, w0, w1, w2,
                  (u32)p[0x1F2u], (u32)p[0x1F3u], (u32)p[0x1F4u]);
}
#endif /* S3_CAL_TWICE */

/* 正常路径：**必须**和 bisect_run() 的子步骤顺序完全一致。
 *
 * 这里曾经和诊断路径不一致（少了 power_on、少了 phy_bbpll_en_usb、函数表用的是
 * 另一个入口、而且那个入口并不会写 g_phyFuns），结果就是 §202 末尾那个
 * "W0 phy start 之后整片从 USB 上消失" —— 现在把原因找到了（§205）：
 *
 * 反汇编 libphy 的 `i2c_bbpll_set()`（我们镜像里 0x42056658）可以看到：
 *     ...
 *     a3 = phy_param;  s8i .a10, a3, 209 / 210     ; 存 I2C 读回值
 *     a3 = phy_param + 0x200
 *     a11 = phy_param[0x2A6]                        ; ← 就是 phy_bbpll_en_usb() 写的那个 byte
 *     bnez a11, 跳过
 *     i2c write(reg 102, sub 5, val 7)              ; ← 这一段是"把内部 USB PHY 关掉"
 *
 * 也就是 IDF Kconfig `ESP_PHY_ENABLE_USB` 那句话的机器码版本：
 * **不显式 phy_bbpll_en_usb(1)，register_chipv7_phy() 就会顺手关掉 USB PHY**，
 * USB-Serial-JTAG 连 `303a:` 都不再出现。我们原来的 s3_win_phy_enable 恰好没调它。
 */
int s3_win_phy_enable(void)
{
    int rc;
    /* §522：IDF 的 esp_phy_enable() 用 s_is_phy_calibrated 保证
     * register_chipv7_phy() 全程只跑一次；之后每次 enable 只调
     * phy_wakeup_init()。我们以前每次回调都重新做完整校准（真板上两次），
     * 可能把已经调好的 RF 状态冲掉。照 IDF 改成一次性校准。 */
    static u32 s_phy_calibrated = 0u;

    /* IDF 在调 register_chipv7_phy 之前会把 efuse 里的 MAC 填进 cal_data.mac
     * （见 esp_phy/src/phy_init.c）。这里先写死成这块板自己的 MAC
     * cc:8d:a2:ec:99:c4；以后改成从 efuse 读。 */
    g_phy_cal.v[4] = 0xccu;
    g_phy_cal.v[5] = 0x8du;
    g_phy_cal.v[6] = 0xa2u;
    g_phy_cal.v[7] = 0xecu;
    g_phy_cal.v[8] = 0x99u;
    g_phy_cal.v[9] = 0xc4u;

#if defined(S3_INJECT_IDF_CAL) && !defined(S3_NO_INJECT_CAL)
    /* §653: 注入从真板 NVS 提取的 IDF cal_data 非零段（136 段/469 字节），
     * 验证 §611 的"g_phy_cal 全零导致扫描 0 AP"假设。
     * 版本 0x2c7、MAC 与上面一致，结构完全对齐。 */
    {
        const u8 *p = s3_idf_payload;
        unsigned k;
        /* §2247 ★★★★★ **校准数据只注入一次。**
         *
         * 真板日志里 `[phy] injected IDF cal (136 runs)` 出现了 **2 次**
         * （line 52 是启动时，line 153 是 `_phy_enable` 第二次回调，
         *  正好在 scan start 之前）。这和 §703 修掉的那个问题是同源的：
         * `_phy_enable` 会被调多次，而 IDF 的 `esp_phy_enable()` 在
         * `phy_get_modem_flag() != 0`（非首次）时**只做 wakeup/pll**，
         * 不会重新整块覆盖校准数据。
         *
         * 重复注入等于在 PHY 已经工作之后又把校准区整体重写一遍 ——
         * 很可能把已经建立的发射链路状态打断。改成只做第一次。 */
        static u32 s_cal_done = 0u;
        if (s_cal_done == 0u) {
            for (k = 0u; k < sizeof(s3_idf_runs) / sizeof(s3_idf_runs[0]); k++) {
                win_memcpy(g_phy_cal.v + s3_idf_runs[k].off, p, s3_idf_runs[k].n);
                p += s3_idf_runs[k].n;
            }
            s_cal_done = 1u;
            s3_ets_printf("[phy] injected IDF cal (%u runs)\n",
                          (unsigned)(sizeof(s3_idf_runs) / sizeof(s3_idf_runs[0])));
        }
    }
#endif

    /* ① 解除 WiFi 掉电 + 开 modem/PHY 时钟 + 复位脉冲 + 解隔离
     *    （= IDF 的 wifi_bt_common_module_enable + phy_module_enable） */
    s3_win_phy_power_on();

    /* ② 告诉 PHY：USB PHY 要留着（否则 i2c_bbpll_set 会把 USB 关掉，见上面） */
    phy_bbpll_en_usb(1u);

    /* ③ 填 g_phyFuns：register_chipv7_phy() 一上来就 `l32i a5, g_phyFuns;
     *    l32i a5, a5, 0x204; callx8 a5`，表是空的就直接跳 0 号地址。
     *    主入口是 libphy 的 phy_get_romfunc_addr()；ROM 的 phy_get_romfuncs()
     *    作为双保险再补一次（两者填的不是同一张表，都调不会有害）。 */
    phy_get_romfunc_addr();
    if (g_phyFuns == 0u) {
        phy_get_romfuncs();
    }
    s3_ets_printf("[phy] g_phyFuns=0x%08x\n", (unsigned)g_phyFuns);

#ifdef S3_REGI2C_SNAP
    /* §4420 在 register_chipv7_phy() **之前**接上模拟总线的写计数包装：
     * PHY 的整个模拟/RF 前端初始化（bias/txcap/BBPLL/FE 通道表）都在
     * register_chipv7_phy 里面发生，晚一步就全漏。 */
    { extern void s3_i2c_hook(void); s3_i2c_hook(); }
#endif

    /* §292 实验：参照工程运行时 SYSCON_WIFI_RST_EN(0x60026018) = 0x3e08，
     * 我们一直是 0。按参照值写一次，看 MAC 块（0x6001c000 段）会不会活过来。 */
    s3_ets_printf("[phy] MAC 0x6001c08c=%08x OPTIONS0=%08x PWC=%08x ISO=%08x CLK=%08x RST=%08x\n",
               (unsigned)*(volatile u32 *)0x6001c08cu,
               (unsigned)*(volatile u32 *)0x60008000u,
               (unsigned)*(volatile u32 *)0x60008090u,
               (unsigned)*(volatile u32 *)0x60008094u,
               (unsigned)*(volatile u32 *)0x60026014u,
               (unsigned)*(volatile u32 *)0x60026018u);
#ifdef S3_MAC_IN_PHY
    /* §2587 ★★★★★★★ **在 PHY 初始化之前把 MAC 写进硬件寄存器。**
     *
     * 同锚点差分（IDF 侧插桩 vs c6LOS 侧快照，锚点都是 PHY 初始化返回那一刻）：
     *   IDF : 0x60033000 = 0xECA28DCC, 0x60033004 = 0x0000C499
     *   我们: 0x60033000 = 0x00000000, 0x60033004 = 0x00000000
     *
     * **IDF 在校准时 MAC 寄存器里已有 MAC 地址，我们是 0。**
     * 而 PHY 的校准结构体里 MAC 就在 offset 4 —— 校准期间硬件寄存器为 0，
     * 很可能让 RF 校准结果无效。
     * 端口原来是在周期扫描里才写（太晚）。 */
    { extern void s3_mac_hw_set(void); s3_mac_hw_set(); }
#endif
#ifdef S3_RTC_PRE
    { extern void s3_rtc_pre_set(void); s3_rtc_pre_set(); }
#endif
#ifdef S3_RTC98
    { extern void s3_rtc98_set(void); s3_rtc98_set(); }
#endif
#ifdef S3_R2C_FIX
    /* §2622 ★★★★★★★★★ **在 PHY 初始化之前**写这 3 个模拟寄存器。
     * 注意：这段**不能**放在 `#ifndef S3_QUIET_PHY` 里
     * （S3_QUIET_PHY 开着时会被整段编译掉 —— 第一次就是这么失效的）。 */
    { extern void s3_r2c_fix(void); s3_r2c_fix(); }
#endif
#ifndef S3_QUIET_PHY
    s3_ets_printf("[phy] calling register_chipv7_phy(mode=%d)\n", (int)S3_PHY_CAL_MODE);
#endif
    /* ④ 主入口（IDF 的 esp_phy_load_cal_and_init 里就直接是这一句；
     *    register_chipv7_phy_init_param() 只在 esp32c2 的 ROM ld 里出现过，
     *    IDF 的 S3 流程从不调它，我们也不调 —— 少一个"自己发明的调用"。 */
    /* §514：IDF 在返回 ESP_CAL_DATA_CHECK_FAIL(1) 时会保存新校准数据并重试，
     * 我们以前直接把 rc=1 带回去 —— 于是 hal_init()（在库回调之前跑）看到的
     * 是**还没初始化好的 RF**，它的 0x60033d14 bit0 握手就永远不完成。
     * 现在先重试两次，让 PHY 在 esp_wifi_init_internal 之前就真的 ready。 */
#ifdef S3_SNAP_PHY
    { extern volatile u32 g_s3_phy_path; g_s3_phy_path = (s_phy_calibrated != 0u) ? 2u : 1u; }
#endif
    if (s_phy_calibrated != 0u) {
        /* §4430 ★★★★★ **重复 enable 必须和 IDF 一样是"什么都不做"。**
         *
         * 依据：IDF 参考固件 ELF（带符号）里 `esp_phy_enable` @0x42063df4
         * 的第一句就是
         *     42063e00  call8  phy_get_modem_flag
         *     42063e03  bnez  a10, 42063e69      ; flag != 0 ⇒ 直接跳到收尾
         * 也就是**只有第一次 enable 才做 common_clock/module_enable/
         * esp_phy_load_cal_and_init/track_pll_init/ant**；flag 非 0 时
         * 只做 `phy_set_modem_flag(modem)` + `phy_track_pll()`（= 本函数结尾
         * 那句 `phy_param_track_tot(1,0)`，二者机器码等价：IDF 的
         * `phy_track_pll_internal` @0x42063ec8 就是 `phy_param_track_tot(1,0)`）。
         *
         * `phy_digital_regs_load()` 也**不在**这条路径上——它只在
         * "flag==0 且 s_is_phy_calibrated!=0"（即 disable 过、但已校准过）
         * 时才跑，正常流程（从不 disable）根本不执行。
         *
         * 端口原来在这里调 `phy_wakeup_init()`：那是**旧版 IDF 的语义**，
         * 这份参考固件里根本没有这个调用点。而 `_phy_enable` 按端口自己的
         * 真板日志在 scan start 之前还会再回调一次（§703 line 164）——
         * 于是我们在**每次扫描/关联前**都重新按默认值冲一遍 PHY 数字/RF 状态，
         * 把标定得到的 TX 链路系数（PA bias / IQ / 功率表）覆盖回默认值，
         * 紧接着发出去的 AUTH 帧自然解不出来（`[ack] s=5`），而 RX 用默认值
         * 照样能收——与"帧内容/提交路径/信道全对、就是不上空口"完全吻合。
         * 这与 §703 修掉的是同一类问题（重复回调重复做初始化），这里把它做完。 */
        s3_ets_printf("[phy] repeat enable: no-op (IDF flag!=0 semantics)\n");
#ifdef S3_SNAP_PHY
        { extern void s3_snap_phy(void); s3_snap_phy(); }
#endif
        rc = 0;
    } else {
#ifdef S3_USE_IDF_CAL
        {   /* §2738 ★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★
             * **直接使用 IDF 在本板校准后存进 NVS 的真实校准数据。**
             * 见 port/s3/phy_cal_idf.c（1904 字节，cal 导出 rc=0）。
             *
             * 为什么这是最后一个变量：数字寄存器（19+41 项）、
             * regi2c 的 0x63/0x66 两个可读块、PHY 使能链 8 个调用
             * 都已逐项对齐，而 RX 仍只产出均匀随机字节。
             * 唯一没被比对过的状态就是这份校准系数。 */
            extern const unsigned char s3_phy_cal_idf[1904];
            volatile unsigned char *dst = (volatile unsigned char *)(void *)&g_phy_cal;
            u32 ci;
            for (ci = 0u; ci < 1904u; ci++) { dst[ci] = s3_phy_cal_idf[ci]; }
            /* PARTIAL(0)：让库使用已存的校准数据，而不是重新校准。 */
            rc = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, 0);
            s3_ets_printf("[phy] IDF-CAL inject, PARTIAL rc=%d\n", rc);
            /* §2790 打印实际使用的 cal_mode，确认没有再被 mode=2 覆盖 */
        }
#else
#ifdef S3_CAL_TWICE
        {   /* §4100 ★★★★★ **CAL-TWICE（真实路径）**：FULL 生成系数 → 立刻用
             * 同一份 cal 做 PARTIAL，等价 IDF 的"FULL 校准→存 NVS→下次启动复用"。
             *
             * 反汇编 libphy 的 register_chipv7_phy（phy_init.o，.text+0x54）：
             *     phy_rfcal_data_check(1, cal, init, ver)   ← 只校验
             *     if (ret != 0) mode = FULL(2)              ← 校验失败升级 FULL
             *     rf_init() / bb_init() / get_temp_init()
             *     rf_cal_data_backup(cal)
             *     phy_rfcal_data_check(0, cal, init, ver)   ← 真正标定
             *     return ret                                 ← **返回的是第一次校验的结果**
             * 所以 rc=1 = "进来时 cal 数据无效"（IDF 首启动同样是 1 并存 NVS）。
             * 只有把 FULL 产生的 cal 数据**再用一次**（PARTIAL）才可能拿到 0；
             * 若 PARTIAL 仍为 1，说明 FULL 没把系数写回 cal 数据。 */
            extern u32 phy_get_rf_cal_version(void);
            const volatile u32 *cw = (const volatile u32 *)(const void *)g_phy_cal.v;
            int r1, r2;
            r1 = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, 2 /* FULL */);
            s3_ets_printf("[cal] ver=%x FULL rc=%d w0=%x w1=%x w2=%x w3=%x w8=%x w16=%x w20=%x\n",
                          (unsigned)phy_get_rf_cal_version(), r1,
                          (unsigned)cw[0], (unsigned)cw[1], (unsigned)cw[2],
                          (unsigned)cw[3], (unsigned)cw[8], (unsigned)cw[16],
                          (unsigned)cw[20]);
            r2 = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, 0 /* PARTIAL */);
            s3_ets_printf("[phy] CAL-TWICE FULL rc=%d PARTIAL rc=%d\n", r1, r2);
            /* §4400 **只有 PARTIAL 校验通过（rc=0）才是"有效校准"现场**，
             * 此时采 phy_param 与 IDF 基线对照。 */
            if (r2 == 0) { extern void s3_cal_dump(void); s3_cal_dump(); }
            rc = r2;
        }
#else
        rc = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, S3_PHY_CAL_MODE);
        s3_ets_printf("[phy] register_chipv7_phy rc=%d\n", rc);
#endif
#endif
#if !defined(S3_USE_IDF_CAL) && !defined(S3_CAL_TWICE)
        if (rc == 1) {
            rc = (int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, S3_PHY_CAL_MODE);
            { int r2_ = rc; (void)r2_; }   /* §2573 诊断打印已删（省 IRAM 12 字节） */
        }
#endif
#ifdef S3_PHY_RST_TIMING
        /* §2573 IDF 在 PHY 初始化**之后**由 phy_module_disable() 重新 assert。
         * 体量放 flash（IRAM 余量≈0）。 */
        { extern void s3_phy_rst_restore(void); s3_phy_rst_restore(); }
#endif
#ifdef S3_SNAP_PHY
        { extern void s3_snap_phy(void); s3_snap_phy(); }
#endif
#ifdef S3_MAC_IN_PHY
        /* §2596 ★★★★★ **PHY 初始化之后再写一次 MAC。**
         * 真板实测：写在 `register_chipv7_phy()` **之前**的那次，
         * 在启动 1 秒后读回已经是 0 —— 库在初始化过程中把它清掉了。
         * 而 IDF 同锚点读到的 0x60033000/04 = 0xECA28DCC / 0x0000C499
         * 一直保持。这里补一次"初始化之后"的写入。 */
        { extern void s3_mac_hw_set(void); s3_mac_hw_set(); }
#endif
        if (rc == 0) {
            s_phy_calibrated = 1u;
        }
    }

    /* §700: IDF 的 esp_phy_enable() 在 register_chipv7_phy() 之后立刻调
     * phy_track_pll() → phy_param_track_tot(wifi=true, ble=false)，做 RF PLL
     * 校准。我们一直没调，怀疑是"MAC 有帧、RF 却发不出去"的根因。 */
    {
        extern void phy_param_track_tot(int en_wifi, int en_ble_154);
        phy_param_track_tot(1, 0);
    }

    /* §1820 ★★★★★ **IDF 的 S3 OSI `_phy_enable` 是两句**：
     *     esp_phy_enable(PHY_MODEM_WIFI);   ← 我们上面的 hook 就是这个
     *     phy_wifi_enable_set(1);           ← **这一句我们一直没有**
     * （components/esp_wifi/esp32s3/esp_adapter.c:624）
     * 它打开 WiFi PHY 的 RF 前端。缺它 ⇒ 整体 RSSI 低约 20dB、
     * 强信号 AP（IDF 能扫到 -52dBm 的那个）连原始帧都收不到。
     * 位置必须放在 power_on + register_chipv7_phy **之后**（和 IDF 一致）。 */
#ifdef S3_PHY_WIFI_SET
    if (rc == 0) {
        extern void phy_wifi_enable_set(unsigned char enable);
        phy_wifi_enable_set(1);
    }
#endif

#ifdef S3_CLK_IDF
    /* §1936 试验：把 `SYSCON_WIFI_CLK_EN(0x60026014)` 改成 IDF 真板扫描时的
     * 值 `0xfffce030`（我们的 OR 做法得到 0xfffce7ff，多出 bit0..3/10/11）。
     * IDF 就是这个值还能收 23 个 AP，所以按它对齐试一次。 */
    *(volatile u32 *)0x60026014u = 0xfffce030u;
    s3_ets_printf("[phy] clk -> idf 0xfffce030\n");
#endif

    /* ⑥ 把 USB PHY 抢回来（即使 ② 生效也补一次，代价极小） */
    s3_win_usb_reclaim();
    return rc;
}

u32 s3_win_phy_cal_word(u32 i)
{
    return ((const u32 *)(const void *)g_phy_cal.v)[i & 0x1FFu];
}

/* ---- §204 跨复位自动二分 -------------------------------------------------
 *
 * 现象：一进 PHY 初始化，整块板子从 USB 上彻底消失（lsusb 里连 303a 都没了），
 * 只能人工断电。一次实验 = 一次盲刷 + 一次拔插电源，效率极低。
 *
 * 办法：把 PHY 前置动作切成 N 个**累积**子步骤，每轮复位只跑 prefix[0..k]，
 * 跑完**故意不喂狗** → RWDT(8s) 复位整片 → 下一轮 k+1。RTC 慢存跨复位不清，
 * 所以用两个 bitmask 记：
 *   BISECT_HUNG：进了这一步、但活到复位都没把标记清掉（= 挂死在这一步），
 *                并且这个 bit 同时当"以后跳过它"的标记（否则会永远卡同一处）；
 *   BISECT_OK  ：这一步活着跑完了（返回了）。
 * 最后一轮把两个 mask 打到串口，一次上电就得到完整故障图。
 *
 * 局限（写在这里免得以后误读）：如果某一步只是**把 USB 掐了**而 CPU 还活着，
 * 它会被记成 OK —— 那种情况只能靠主机端串口日志辨认：
 * 最后一条 `[bisect] step N enter` 后面没有 `ok`，就是它。
 */
#define BISECT_N     6u
#define BISECT_CUR   0x50000A20u
#define BISECT_HUNG  0x50000A24u
#define BISECT_OK    0x50000A28u
#define BISECT_DONE  0x50000A2Cu
#define BISECT_MAGIC 0x600DD0E0u
/* 上电后 RTC 慢存是**随机值**（只有掉电才清）。没有这个校验字，BISECT_CUR
 * 可能一上来就是 0x7fffffff，于是第一轮直接打印"done"把整个二分跳过去。 */
#define BISECT_INIT  0x50000A30u
#define BISECT_INIT_MAGIC 0x600DD0E1u

static u32 bisect_get(u32 addr) { return *(volatile u32 *)addr; }
static void bisect_set(u32 addr, u32 v) { *(volatile u32 *)addr = v; }
static void bisect_or(u32 addr, u32 bits) { *(volatile u32 *)addr = *(volatile u32 *)addr | bits; }
static void bisect_andn(u32 addr, u32 bits) { *(volatile u32 *)addr = *(volatile u32 *)addr & ~bits; }

/* 执行"第 k 个子步骤"本身（k>=1）。返回非 0 表示这一步自己报告失败。
 * 顺序和 IDF esp_phy_enable() 一致：common clock → phy_module_enable
 * → phy_bbpll_en_usb → (cal data) → register_chipv7_phy。 */
static u32 bisect_run(u32 k)
{
    if (k == 1u) {
        s3_win_phy_clock_enable();                       /* WIFI_CLK_EN */
        return 0u;
    }
    if (k == 2u) {
        s3_win_phy_power_on();                           /* PWC/ISO/RST pulse */
        return 0u;
    }
    if (k == 3u) {
        phy_bbpll_en_usb(1u);                            /* 别把 USB PHY 关掉 */
        return 0u;
    }
    if (k == 4u) {
        phy_get_romfunc_addr();                          /* 填 g_phyFuns */
        return (g_phyFuns == 0u) ? 1u : 0u;
    }
    if (k == 5u) {
        return (u32)(int)register_chipv7_phy(s3_phy_init_data, &g_phy_cal, S3_PHY_CAL_MODE);
    }
    return 0u;
}

/* 返回 1 = 二分已经全部完成（正常流程可以继续）；0 = 本轮试到某一步为止，
 * 调用者应该停下来（不喂狗），让 RWDT 复位后继续下一轮。 */
u32 s3_win_phy_bisect(void)
{
    u32 k;
    u32 s = 1u;

    if (bisect_get(BISECT_INIT) != BISECT_INIT_MAGIC) {
        /* 刚上电（或上一次是人手动断电）：账本清零 */
        bisect_set(BISECT_CUR, 0u);
        bisect_set(BISECT_HUNG, 0u);
        bisect_set(BISECT_OK, 0u);
        bisect_set(BISECT_DONE, 0u);
        bisect_set(BISECT_INIT, BISECT_INIT_MAGIC);
    }
    if (bisect_get(BISECT_DONE) == BISECT_MAGIC) {
        return 1u;
    }
    k = bisect_get(BISECT_CUR);
    if (k >= BISECT_N) {
        s3_ets_printf("[bisect] done hung=0x%08x ok=0x%08x\n",
                   (unsigned)bisect_get(BISECT_HUNG), (unsigned)bisect_get(BISECT_OK));
        bisect_set(BISECT_DONE, BISECT_MAGIC);
        return 1u;
    }
    s3_ets_printf("[bisect] round k=%u\n", (unsigned)k);
    while (s <= k) {
        if ((bisect_get(BISECT_HUNG) & (1u << s)) != 0u) {
            s3_ets_printf("[bisect]   step %u SKIP(以前挂死过)\n", (unsigned)s);
            s = s + 1u;
            continue;
        }
        s3_w2c_wdt_feed();                         /* 每步都从满 8s 开始计时 */
        bisect_or(BISECT_HUNG, 1u << s);       /* 先进"挂死候选"，跑完再清 */
        s3_ets_printf("[bisect]   step %u enter\n", (unsigned)s);
        {
            u32 rc = bisect_run(s);

            s3_ets_printf("[bisect]   step %u ok rc=%u\n", (unsigned)s, (unsigned)rc);
        }
        bisect_andn(BISECT_HUNG, 1u << s);
        bisect_or(BISECT_OK, 1u << s);
        s = s + 1u;
    }
    bisect_set(BISECT_CUR, k + 1u);
    return 0u;
}
#else
int s3_win_phy_enable(void)
{
    return -1;      /* 没链 libphy */
}

u32 s3_win_phy_bisect(void)
{
    return 1u;      /* 没链 libphy：直接当二分完成 */
}

u32 s3_win_phy_step(u32 step)
{
    (void)step;
    return 0xFFFFFFFFu;   /* 没链 libphy */
}

u32 s3_win_phy_funcs_word(void)
{
    return 0u;
}

u32 s3_win_phy_romfuncs_ret(void)
{
    return 0u;
}

u32 s3_win_find_phytab(void)
{
    return 0u;
}

u32 s3_win_phy_cal_word(u32 i)
{
    (void)i;
    return 0u;
}
#endif

/* libphy.a 里的入口（闭源，windowed ABI，只能从孤岛里调）。
 * 需要链接 libphy.a 的构建才定义 S3_WITH_LIBPHY。 */
#ifdef S3_WITH_LIBPHY
u32 phy_get_rf_cal_version(void);

u32 s3_win_phy_cal(void)
{
    return phy_get_rf_cal_version();
}
#else
u32 s3_win_phy_cal(void)
{
    return 0xDEADu;      /* 没链 libphy：用来验证桥本身 */
}
#endif

/* 通过 ROM 的 Cache_Enable_ICache() 使能 I-cache（IDF 自己也是这么做的，
 * 见 hal/esp32s3/include/hal/cache_ll.h）。ROM 是 windowed ABI，所以本函数
 * 必须在这个 -mabi=windowed 的孤岛里实现，由 win_bridge 的 trampoline 调进来。 */
u32 s3_win_cache_enable(void)
{
    void (*fn)(u32) = (void (*)(u32))0x40001878u;   /* ROM: Cache_Enable_ICache */

    fn(0u);
    return 0u;
}

/* 清 I-cache：ROM 的 Cache_Invalidate_ICache_All(0x400016d4)。
 * 之前从 call0 直接调会"一调就死"，其实是 ROM 的 windowed ABI 问题；
 * 放在这个 windowed 孤岛里调才是对的。 */
u32 s3_win_cache_invalidate(void)
{
    void (*fn)(void) = (void (*)(void))0x400016d4u;

    fn();
    return 0u;
}

/* 读 ROM 的 Cache_Get_IROM_MMU_End / Cache_Get_DROM_MMU_End（判断 IROM 在 512 项表里的切分点） */
u32 s3_win_irom_mmu_end(void)
{
    return ((u32 (*)(void))0x4000195cu)();
}

u32 s3_win_drom_mmu_end(void)
{
    return ((u32 (*)(void))0x40001968u)();
}

/* ROM Cache_Invalidate_Addr(addr, size) @0x400016b0 —— 按地址失效（esp-hal 就是这么做的） */
u32 s3_win_cache_invalidate_addr(u32 addr, u32 size)
{
    void (*fn)(u32, u32) = (void (*)(u32, u32))0x400016b0u;

    fn(addr, size);
    return 0u;
}

/* ROM Cache_Suspend_ICache @0x4000189c —— 返回挂起前的状态 */
u32 s3_win_cache_suspend_icache(void)
{
    return ((u32 (*)(void))0x4000189cu)();
}

/* ROM Cache_Resume_ICache @0x400018a8 */
u32 s3_win_cache_resume_icache(u32 state)
{
    ((void (*)(u32))0x400018a8u)(state);
    return 0u;
}

/* ROM rom_config_instruction_cache_mode(size, ways, line) @0x40001a1c
 * IDF 就是靠它配置 I-cache 的容量/相联度/行大小（而不只是改 CTRL 那一位）。 */
u32 s3_win_config_icache_mode(u32 size, u32 ways, u32 line)
{
    ((void (*)(u32, u32, u32))0x40001a1cu)(size, ways, line);
    return 0u;
}

/* esp_wifi_init_internal 是 windowed ABI（入口是 entry a1,32），必须从这个
 * -mabi=windowed 的孤岛里调用；从 call0 直接 callx 会在 entry 指令上
 * IllegalInstruction。 */
extern int esp_wifi_init_internal(const void *cfg);

u32 s3_win_wifi_init(void *cfg)
{
    return (u32)esp_wifi_init_internal(cfg);
}

/* wifi_glue.c 现在是 windowed 编译，call0 侧必须经孤岛调它 */
extern void s3_wifi_osi_init(void);
extern u32  s3_wifi_osi_funcs_ptr(void);

extern void *s3_wifi_cfg_ptr(void);
extern void *s3_wifi_calls_ptr(void);

extern u32 s3_wifi_bringup(void);
u32 s3_win_bringup(void) { return s3_wifi_bringup(); }

u32 s3_win_cfg_ptr(void)   { return (u32)s3_wifi_cfg_ptr(); }
u32 s3_win_calls_ptr(void) { return (u32)s3_wifi_calls_ptr(); }

u32 s3_win_osi_init(void)
{
    s3_wifi_osi_init();
    return s3_wifi_osi_funcs_ptr();
}

/* 通用 windowed 调用：以窗口化 ABI 调用任意函数地址，传一个参数 */
u32 s3_win_call1(u32 fn, u32 arg)
{
    return ((u32 (*)(u32))fn)(arg);
}

/* 放在 .flash.text 末尾的 call0 函数：用于验证"高偏移处的取指"是否正常。
 * 注意它不用 windowed ABI（就是普通 C 函数），所以没有 entry/retw。 */
__attribute__((section(".flashend.test"), noinline, used))
u32 s3_flash_end_test(u32 x)
{
    return x + 9u;
}

/* esp_wifi_start()：闭源库里的公开 API，同样是 windowed ABI。 */
extern int esp_wifi_start(void);
u32 s3_win_wifi_start(void)
{
    return (u32)(int)esp_wifi_start();
}

/* ---- 对照实验：整个 WiFi 主流程都在 windowed 岛里跑 ---------------------
 * 任务入口本身也是 windowed（配合 port_task_ctx_create 的 ABI 标志），
 * 这样任务 1 的执行流里完全没有 call0<->windowed 混用，
 * 只剩内核原语（经 port/s3/w2c.S 的正规壳）。 */
/* 阶段信标：每进一个危险调用之前先写 RTC 慢存 0x50000A10。
 * 这些调用（libphy 校准、esp_wifi_init_internal）会**忙等死转**，整块板子从
 * USB 上消失；RTC 慢存跨 CPU 复位不清，所以复位后读这个字就知道上一轮死在哪。
 * 同时每步之后 feed 一次 RWDT（见 os_wdt_start）：超过 8s 没 feed 就整片复位，
 * 板子自己回来，不用人工断电。 */
#define WSTAGE(v) do { *(volatile unsigned int *)0x50000A10u = (v); } while (0)

__attribute__((section(".flash.text")))
u32 s3_win_wifi_main(void)
{
    u32 rc = 0;

    /* 报一下自己的任务 id：诊断输出里 taskN 的身份要靠这个对上号 */
    s3_ets_printf("[wifimain] id=%u tick=%u\n", (unsigned)s3_w2c_current_task(),
               (unsigned)s3_w2c_tick_get());
    /* §421 诊断：钉住库的 wifi init 状态机是从哪一步开始变成 2 的。 */
    {
        extern unsigned char g_wifi_osi_funcs_md5[];
        extern int s3_ets_printf(const char *fmt, ...);
        volatile u32 *wst = (volatile u32 *)(void *)(g_wifi_osi_funcs_md5 + 4);
        s3_ets_printf("[wst] entry=%u\n", (unsigned)*wst);
    }
#ifdef S3_PHY_BISECT
    /* §204：跨复位自动二分。没跑完就停在这儿**不喂狗**，让 RWDT(8s) 复位，
     * 下一轮继续；跑完了（或没开这个开关）才走正常流程。 */
    if (s3_win_phy_bisect() == 0u) {
        for (;;) { }
    }
    s3_ets_printf("[wifimain] bisect passed, normal flow\n");
#endif
    WSTAGE(0x1001u); s3_w2c_wdt_feed();
    s3_win_log("W0 phy start\n");
    WSTAGE(0x1002u); s3_w2c_wdt_feed();
    (void)s3_win_phy_cal();
    { extern unsigned char g_wifi_osi_funcs_md5[]; volatile u32 *w = (volatile u32 *)(void *)(g_wifi_osi_funcs_md5 + 4);
      s3_ets_printf("[wst] after phy_cal=%u\n", (unsigned)*w); }
    WSTAGE(0x1003u); s3_w2c_wdt_feed();
#ifndef S3_PHY_VIA_OSI
    (void)s3_win_phy_enable();
#else
    s3_ets_printf("[phy] 跳过手动初始化：交给 OSI _phy_enable 回调\n");
#endif
    { extern unsigned char g_wifi_osi_funcs_md5[]; volatile u32 *w = (volatile u32 *)(void *)(g_wifi_osi_funcs_md5 + 4);
      s3_ets_printf("[wst] after phy_enable=%u\n", (unsigned)*w); }
    WSTAGE(0x1004u); s3_w2c_wdt_feed();
    s3_win_log("W1 bringup\n");
    WSTAGE(0x1005u); s3_w2c_wdt_feed();
    rc = s3_wifi_bringup();
    WSTAGE(0x1006u); s3_w2c_wdt_feed();
    s3_ets_printf("[wifi] bringup rc=%u\n", (unsigned)rc);
    s3_win_log("W2 bringup returned\n");
#ifdef S3_WITH_LWIP
    /* §210/§215：bringup 成功就把 IP 栈接上（lwIP + DHCP + RX 回调），
     * 然后关联 AP、等 DHCP 拿到地址，最后取 https://qq.com。
     * 这一段是"关联之后"的路径，只有 -DS3_WITH_LWIP 的镜像才有。 */
    if (rc == 0u) {
        extern int  c6_lwip_start(const unsigned char *mac);
        extern void c6_lwip_poll(void);
        extern u32  s3_w2c_task_delay(u32 ticks);
        static const unsigned char lwip_mac[6] = { 0xccu, 0x8du, 0xa2u, 0xecu, 0x99u, 0xc4u };
        int irc = 0;
        u32 n = 0u;

#ifdef S3_NO_TCPIP_TASK
        /* §2904 ★★★★★ **本轮不接 lwIP 的线程，只跑 WiFi 关联/扫描路径。**
         *
         * 真板取证（`[ppq6] … sb=0 sc=1` / `init=0` / `state=3` / `rc=0` 之后）：
         * `c6_lwip_start()` 的第一句 `tcpip_init()` 内部就 `sys_thread_new("tcpip")`
         * → `s3_w2c_task_create` + 新建窗口化任务 → 该任务第一次
         * `retw.n` 就 `TRAP cause=0 pc=s3_ets_printf`、`a0=s_thread_thunk`。
         * 这正是"新任务第一次被调度就崩"的已知缺陷（`port_task_ctx_create`/
         * `port_task_switch`），本轮明确不修。
         * 另一条约束：`port/s3/lwip/*` 是用 `LWIP_CF` 编的，`-DS3_NO_TCPIP_TASK`
         * 传不到 `sys_arch.c`（Makefile 里只给 `S3_BLOCK_AUTH_TX` 做了桥接），
         * 所以这里直接从**调用点**跳过 lwIP，扫描/关联这一段一点都不依赖它。 */
        s3_ets_printf("[lwip] skipped (S3_NO_TCPIP_TASK)\n");
        (void)lwip_mac;
#else
        irc = c6_lwip_start(lwip_mac);
#endif

        s3_ets_printf("[lwip] start rc=%d\n", irc);
        {
            extern void s3_wifi_dump_osi(const char *tag);

            s3_wifi_dump_osi("init 之后");
        }
        WSTAGE(0x1010u);
        /* 关联 + 等 IP（阶段信标：0x1021 关联中、0x1022 关联成功、0x1023 拿到 IP） */
        {
            /* §279：闭源库的 `sta_is_wpa3_enabled()` 会解引用 `g_cnxMgr+0x1b4`
             * （IDF 里由 wpa_supplicant 调 `esp_wifi_register_wpa_cb_internal()`
             * 填的 WPA 回调表）。我们没有 supplicant → NULL → cause=0x1c。
             * 这里注册一个全零表：`*(cb+0x48)==0` ⇒ 它返回"非 WPA3"，正是我们要的。
             * **故意放在这个 TU（windowed 岛）里**：wifi_glue.c 的 .text/.bss
             * 一点不动，避免 §271 那种"改几十字节就换分支"的坑。 */
            extern int esp_wifi_register_wpa_cb_internal(void *cb);
            /* 每个槽都填"返回 0"的窗口化桩（否则库里 callx8 到 NULL，§279），
             * 只有 +0x48（word 18）留 0 —— 那一格是被当布尔量读的。 */
            extern int s3_wpa_cb_stub(void);
            static u32 s_wpa_cb_zero[24];
            {
                u32 k = 0u;

                for (k = 0u; k < 24u; k++) { s_wpa_cb_zero[k] = (u32)(void *)s3_wpa_cb_stub; }
                s_wpa_cb_zero[18] = 0u;
            }
            /* §3201 ★★★★★ **slot2(+8) 必须补成端口自己的 `s3_auth_push`。**
             *
             * 这张表是本 TU 注册、并且**整轮常驻**的那一张：后面的
             * `s3_wpa_cb_install()` 看到 `g_ic+0x1b4 != 0` 就会直接早退，
             * 不会再把 wifi_glue 那张带 s3_auth_push 的表装回来。
             * 库在 `cnx_start_handoff_cb` 里的调用序列是
             *   l32i a6,[g_ic+0x1b4]; l32i a6,[a6+8]; mov a10,bss+4; callx8 a6
             * 只有 slot2 才把 node(`bssid-4`) 记进 RTC 0x500003E4。
             * 之前这里填的是"只返回 0"的 stub，真板表现就是
             *   `[kick] hcb=0 node=0` ⇒ 端口拿不到 node ⇒ AUTH 帧发不出去。
             * 其余槽保持返回 0；word18(+0x48) **必须保持 0**——库的
             * `sta_is_wpa3_enabled` 把它当布尔量读，非 0 会改走 SAE/WPA3。 */
#if defined(S3_AUTH_PUSH) || defined(S3_AUTH_PUSH2) || defined(S3_AUTH_PUSH_CB_ONLY)
            {
                extern int s3_auth_push(void *bssid);
                s_wpa_cb_zero[2] = (u32)(void *)&s3_auth_push;
            }
#endif
            /* §3700 M1：slot5(+20) = `wpa_funcs.wpa_sta_rx_eapol`。
             * 库的 `sta_rx_eapol` 只对 `g_ic+0x1FD` ∈ {4,8,12} 才走
             * wpa2 表（+0x1b8），而端口必须保持 +0x1FD=3（assoc 的 RSN IE），
             * 所以这条槽位在本工程里也是备胎；真正的交付在
             * `wifi_glue.c` 的 RX 钩子里（EAPOL 帧直接喂 supplicant）。
             * 两处填同一个函数，谁先到都不会重复处理（按 replay 去重）。 */
            {
                extern int c6_wpa_sm_rx_eapol(void *src, void *buf,
                                              unsigned int elen);
                s_wpa_cb_zero[5] = (u32)(void *)&c6_wpa_sm_rx_eapol;
            }
            s3_ets_printf("[wifi] register_wpa_cb=%d\n",
                       esp_wifi_register_wpa_cb_internal((void *)s_wpa_cb_zero));
            s3_ets_printf("[reg] s2=%x t=%x\n", (unsigned)s_wpa_cb_zero[2],
                          (unsigned)(u32)(void *)s_wpa_cb_zero);
            extern u32 s3_wifi_associate(const char *ssid, const char *pass);
            extern int s3_wifi_wait_connected(int ms);
            extern int c6_lwip_wait_ip(int ms);
            extern void c6_lwip_print_ip(void);
            const char *ssid = (const char *)S3_WIFI_SSID;
            const char *pass = (const char *)S3_WIFI_PASS;

            extern void s3_wifi_dump_osi(const char *tag);
            extern void s3_wifi_dump_events(const char *tag);

            WSTAGE(0x1021u);
            (void)s3_wifi_associate(ssid, pass);
            s3_wifi_dump_osi("start+scan 之后");
            s3_wifi_dump_events("start+scan 之后");
            if (s3_wifi_wait_connected(15000) != 0) {
                extern int c6_lwip_start_dhcp(void);

                WSTAGE(0x1022u);
                s3_ets_printf("[wifi] 已关联（DHCP 见下）\n");
                s3_wifi_dump_osi("关联成功");
                s3_wifi_dump_events("关联成功");
#if defined(S3_NO_TCPIP_TASK)
                /* 整段 lwIP 已在上面 `c6_lwip_start` 那处跳过，这里什么都不做。 */
#elif defined(S3_NO_DHCP)
                /* §4011 **P1 闸门**：只验"tcpip 线程建得出来、WiFi 主任务还活"，
                 * 不启动 DHCP —— AP 不在空口时 DHCP 必然等满 20 s 超时，
                 * 白白占掉烧板窗口，也让 P1 的判据（[stk]/[lwip] tcpip）被噪声淹没。
                 * P2/P3 验完 tcpip 线程是好的之后，构建脚本去掉这个宏即可放开。 */
                s3_ets_printf("[lwip] dhcp skipped (S3_NO_DHCP)\n");
#else
                /* §4013 ★★★★★ P2/P3：DHCP 改由 **tcpip 线程** 启动
                 * （`c6_lwip_start_dhcp` 内部走 `tcpip_try_callback`）。
                 * 等地址期间 `c6_lwip_wait_ip` 会泵 `s3_wifi_isr_poll()` ——
                 * 这个端口的收包不是中断驱动，不泵的话 DHCP OFFER/ACK
                 * 根本进不了 lwIP（见 /tmp/dhcp-plan.md 结论 3）。 */
                if (c6_lwip_start_dhcp() == 0) {
                    if (c6_lwip_wait_ip(20000) != 0) {
                        WSTAGE(0x1023u);
                        c6_lwip_print_ip();
                    } else {
                        s3_ets_printf("[lwip] DHCP 超时\n");
                    }
                }
#endif
            }
        }
#ifndef S3_NO_TCPIP_TASK
        while (n < 2000u) {          /* 先跑一段，让 DHCP/DNS 有机会动起来 */
            c6_lwip_poll();
            s3_w2c_task_delay(1u);
            n = n + 1u;
        }
        WSTAGE(0x1011u);
        s3_ets_printf("[lwip] polled %u\n", (unsigned)n);
        /* §4014 ★ 唯一的 HTTPS 调用点（默认关：默认构建带 -DS3_NO_TCPIP_TASK，
         * 上面整段 `#ifndef` 已经把它编译掉了；这里再要求显式的
         * -DS3_HTTPS_DEMO（`https` 目标在 HTTPS_CDEFS 里给），
         * 使"起 tcpip"与"跑 HTTPS 验收"可以独立开关）。 */
#if defined(S3_WITH_HTTPS) && defined(S3_HTTPS_DEMO)
        {
            /* §4012 ★★★★★ HTTPS 验收接线：`c6_https_demo()` 在 ELF 里一直存在
             * （`nm` 有 `T c6_https_demo`）却**没有任何调用点**，所以之前
             * 就算 DHCP 拿到地址也不会去打 www.qq.com。这里在 IP 就绪后才调，
             * 避免 AP 不在时 `getaddrinfo` 在 DNS 上白等（lwIP 的
             * netconn_gethostbyname 没有超时上限）。
             * 地址来自 `c6_lwip_wait_ip` / `c6_lwip_print_ip` 记录进
             * `g_s3_got_ip4` 的那一份（见 c6_lwip_port.c §4013）。 */
            extern int c6_https_demo(void);
            extern unsigned int c6_lwip_got_ip4(void);
            unsigned int ip4 = c6_lwip_got_ip4();
            int hrc;

            if (ip4 != 0u) {
                hrc = c6_https_demo();
                s3_ets_printf("[https] demo rc=%d\n", hrc);
            } else {
                /* 本轮 AP 不在空口 ⇒ 预期就走这条；AP 回来后这里应变成
                 * `[https] status=200` / `[https] title ok`。 */
                s3_ets_printf("[https] skipped (no ip)\n");
            }
            WSTAGE(0x1020u);
        }
#endif
#else
        (void)n;
#endif
    }
#endif
    return rc;
}

/* 最小 windowed 任务（§239）：只打印 + 让出 CPU，用来单独验证
 * "新建 windowed 任务的第一次进入"这条路。 */
__attribute__((section(".flash.text")))
void s3_win_hello_task(void *arg)
{
    u32 n = 0u;

    s3_ets_printf("[w%u] hello, windowed task (sp=%08x)\n",
               (unsigned)(u32)arg, (unsigned)s3_w2c_sp_probe());
    for (;;) {
        s3_w2c_task_delay(20u);
        n = n + 1u;
        if ((n & 0x3u) == 0u) {
            s3_ets_printf("[w%u] tick %u\n", (unsigned)(u32)arg, (unsigned)n);
        }
    }
}

void s3_win_wifi_main_task(void *arg)
{
    u32 rc;

    (void)arg;
    rc = s3_win_wifi_main();
    /* 结果写进 RTC（窗口ed 里不能直接调 call0 的 s3_beacon） */
    *(volatile unsigned int *)0x50001200u = rc;
    /* §2367 ★★★★★ 这里原来是 `for (;;) { }` —— 纯自旋、永不让出。
     * 真板实测：主任务 prio=1 一直 RUNNING，ppTask(prio=2) 状态 READY
     * 但 switches=0，永远轮不上（S3_NO_PREEMPT=1 是协作式调度）。
     * 改成每轮主动延时 1 tick，ppTask 才有机会消费 xphyQueue 里的消息。 */
    for (;;) { (void)s3_w2c_task_delay(1u); }
}

/* ---- windowed 调用链跨任务切换的压力实验 --------------------------------
 * 目的：单独验证"windowed 代码在让出 CPU 再回来之后，寄存器窗口还对不对"，
 * 完全不涉及 WiFi 库。如果这里就崩，说明问题在我们的上下文切换，
 * 而不是闭源库。
 *
 * 递归里故意写 `+ 1u`，防止编译器把尾递归优化成循环（那样就不占窗口了）。
 */
extern u32 s3_w2c_task_delay(u32 ticks);

/* 最内层先跑一次深链：s3_win_deep12_entry(8) 用 call12 递归 8 层，
 * s3_win_deep(16) 递归 16 层 —— 4 个窗口装不下，必然触发
 * _win_ovf4/8/12 与 _win_unf4/8/12。返回值是固定算术值，
 * 所以计数器的整除关系能直接证明整条链算对了。 */
__attribute__((section(".flash.text")))
u32 s3_win_stress(u32 depth, u32 rounds)
{
    if (depth == 0u) {
        u32 v = s3_win_deep12_entry(8u);   /* = 8 + (1+2+...+11) = 74 */
        u32 w = s3_win_deep(16u);          /* = 17 */

        s3_w2c_task_delay(1u);             /* 真正切到别的任务 */
        return rounds + v + w;             /* 每轮 +91 */
    }
    return s3_win_stress(depth - 1u, rounds) + 1u;
}

__attribute__((section(".flash.text")))
void s3_win_stress_task(void *arg)
{
    extern int s3_wifi_test_recv(u32 rounds);
    volatile u32 *d = (volatile u32 *)0x50000A40u;

    (void)arg;
    {
        /* §383：**必须显式打开祖先窗口 spill**。
         * `g_s3_win_spill_en` 只在 `s3_wifi_osi_init()` 里被置 1，而这条
         * 隔离测试用例根本不走那条路径 ⇒ 一直是 0 ⇒ W2C 壳里的 WIN_SPILL
         * 被跳过 ⇒ "深递归帧还活着的窗口" 在被切走时**没有被存到栈上**，
         * 切回来就再也找不回来了（阶段 3c 在 dep=1 就卡死，而 3a/3b 通过，
         * 正是因为它们切换时窗口已经弹空/还没压深）。 */
        extern u32 g_s3_win_spill_en;
        g_s3_win_spill_en = 1u;
    }
    d[0] = 0xC0DE1234u;              /* 已进入 windowed 任务 */
    d[3] = (u32)s3_wifi_test_recv(1u);   /* 库→_queue_recv 最小复现 */
    d[4] = 0xC0DE5678u;              /* 那条路径没崩 */

    /* 阶段 1：只 delay（浅 windowed 链 + 真的切走再回来） */
    {
        u32 i;
        for (i = 0u; i < 3u; i++) {
            s3_w2c_task_delay(1u);
            d[5] = d[5] + 1u;
        }
    }
    d[8] = 0xAAAA0001u;

    /* 阶段 2：只跑递归深链（不切换，纯窗口溢出/欠载） */
    {
        u32 v = s3_win_deep12_entry(8u);   /* 期望 74 */
        u32 w = s3_win_deep(16u);          /* 期望 17 */

        d[6] = v * 1000u + w;
    }
    d[8] = 0xAAAA0002u;

    /* 阶段 3：递归深链 + 切换。逐级加深度，d[9] 记下最后一次尝试的深度，
     * 卡住时读 d[9] 就知道多深的链 + 切换会坏。 */
    {
        u32 dep;

        /* §382：把阶段 3 拆成三个隔离项，一次上板就能定位：
         *   d[10] = 3a：深递归**之后**才 delay（递归已经返回、栈已弹空）
         *   d[11] = 3b：delay **之后**再做深递归
         *   d[12] = 3c：递归里 delay（原来的 s3_win_stress 形态）
         * 每一步都写自己的槽，卡在哪一步一眼可见。 */
        d[10] = 0u;
        d[11] = 0u;
        d[12] = 0u;
        for (dep = 1u; dep < 6u; dep++) {
            d[9] = dep;
            d[10] = dep;
            d[7] = d[7] + s3_win_deep12_entry(8u) + s3_win_deep(16u);
            s3_w2c_task_delay(1u);           /* 3a：递归完再切 */
            d[10] = 0x100u + dep;

            d[11] = dep;
            s3_w2c_task_delay(1u);           /* 3b：先切再递归 */
            d[7] = d[7] + s3_win_deep12_entry(8u) + s3_win_deep(16u);
            d[11] = 0x200u + dep;

            d[12] = dep;
            /* §394：先试**不递归、只切**（等同 s3_win_stress 的最内层），
             * 用来区分"切换本身坏"与"深链 + 切换交互坏"。 */
            d[13] = 0x500u + dep;
            d[7] = d[7] + s3_win_deep12_entry(8u);
            s3_w2c_task_delay(1u);
            d[7] = d[7] + s3_win_deep(16u);
            d[13] = 0x600u + dep;
            /* 真正的交互形态 */
            d[7] = d[7] + s3_win_stress(dep, dep);
            d[12] = 0x300u + dep;

            d[9] = 0x400u + dep;
        }
    }
    d[8] = 0xAAAA0003u;

    for (;;) {
        d[1] = d[1] + 1u;
        s3_w2c_task_delay(1u);
    }
}

