/* c6LOS 的 lwIP 端口层（平台钩子 + netif 粘合）
 *
 * 位置说明：这个文件属于**将来的**"IP 栈"阶段（docs/wifi-plan.md §207），
 * 现在只保证「能编译、能归档」，还没有接进 c6os.elf —— 因为 WiFi 关联本身
 * 还没在真板上跑通，先接进来只会给一个无法验证的镜像增加风险。
 *
 * 编译期约定：
 *   - 本文件用 -mabi=windowed 编译（和闭源 WiFi 库一致），因为 linkoutput()
 *     要调 libnet80211 的 esp_wifi_internal_tx()（windowed ABI）。
 *   - 内核侧（call0）不能直接调本文件的函数，必须走 port/s3/w2c.S 的正规壳。
 *
 * lwIP 侧要我们提供的东西只有四样（NO_SYS=1 时）：
 *   1) sys_now()            —— 毫秒时基（timeouts 用）
 *   2) netif->linkoutput    —— 发一帧 802.3
 *   3) RX 入口              —— 收到一帧 802.3 后丢给 netif->input()
 *   4) LWIP_PLATFORM_DIAG/ASSERT/RAND（见 arch/cc.h）
 *
 * 已核实（§207）：IDF 的 S3 闭源库确实导出这三个 L2 钩子 ——
 *   esp_wifi_internal_tx            libnet80211.a
 *   esp_wifi_internal_reg_rxcb      libnet80211.a
 *   esp_wifi_internal_free_rx_buffer libpp.a
 * 也就是说：**L2 由我们用，ARP/IP/TCP/UDP/DHCP/DNS 全归 lwIP**，
 * 不需要 esp_netif / FreeRTOS / esp_event 那一整套。
 */
#include "lwip/opt.h"
#include "lwip/init.h"
#include "lwip/netif.h"
#include "lwip/dhcp.h"
#include "lwip/pbuf.h"
#include "lwip/etharp.h"
#include "lwip/err.h"
#include "lwip/timeouts.h"
#include "lwip/tcpip.h"
#include "netif/ethernet.h"

/* ---- 平台钩子 ---------------------------------------------------------- */

void c6lwip_diag(const char *fmt, ...)
{
    (void)fmt;      /* 诊断输出先留空：等接进镜像时改用内核的 kprintf */
}

void c6lwip_assert(const char *msg)
{
    (void)msg;
    for (;;) { }    /* 断言就是停机；真接进来时改成 panic */
}

unsigned int c6lwip_rand(void)
{
    static unsigned int s = 0x2545F491u;

    s = s * 1103515245u + 12345u;
    return s >> 8;
}

/* 毫秒时基：lwIP 的 timeouts/重传全靠它。由内核的 tick 换算。
 * （s3_w2c_tick_get / s3_w2c_tick_hz 是 port/s3/w2c.S 提供的 windowed 壳） */
extern unsigned int s3_w2c_tick_get(void);
extern unsigned int s3_w2c_tick_hz(void);

u32_t sys_now(void)
{
    unsigned int hz = s3_w2c_tick_hz();
    unsigned long long t = s3_w2c_tick_get();

    if (hz == 0u) {
        return (u32_t)t;
    }
    return (u32_t)((t * 1000ull) / (unsigned long long)hz);
}

/* ---- L2 粘合 ----------------------------------------------------------- */

/* 闭源库里的函数（windowed ABI），故意不引 esp_wifi 头文件：
 * 我们的构建里没有 IDF 的 include 树。原型照 esp_wifi.h 抄。 */
#define C6_WIFI_IF_STA 0
extern int  esp_wifi_internal_tx(int iface, void *buffer, unsigned short len);
extern int  esp_wifi_internal_reg_rxcb(int iface, void *cb);
extern void esp_wifi_internal_free_rx_buffer(void *eb);

/* §848: 扫描 rec[0] 是最强邻居，RC seed 把它的 BSSID 灌进 cnx 节点 →
 * 连邻居 → WPA 密码不符 → 无 DHCP 回应（TX=5/RX=0）。
 * §846 wrap get_ap_records 破坏库 BSS 链表；§847 wrap scan_start 破坏扫描
 * （--wrap 拦截库内部所有调用点）。改为 wrap cnx_add_rc：只在 seed 的固定
 * slot 地址上把 BSSID(+4..+9) 改成目标，库自身调用（别的指针）原样透传。
 * wifi_glue.c 保持字节不变（任何改动都破坏脆弱的同步扫描）。 */
#ifdef S3_TARGET_BSSID
extern void __real_cnx_add_rc(void *bss);
void __wrap_cnx_add_rc(void *bss)
{
    if ((unsigned long)bss == 0x3fcd6b48ul) {
        unsigned char *b = (unsigned char *)bss;
        b[4] = 0xdcu; b[5] = 0xd8u; b[6] = 0x7cu;
        b[7] = 0x5au; b[8] = 0x7au; b[9] = 0x46u;
    }
    __real_cnx_add_rc(bss);
}
#endif

/* §852: 诊断 mgmt 帧发送——auth/assoc 帧到底有没有尝试发出去。
 * send_mgmt(buf,subtype,extra): a11=subtype(176=auth,32=assoc_req,160=disassoc)
 * 复用 g_lwip_stage[2]=总调用/[3]= subtype 位图（不新增 BSS，scan 对布局极敏感）。
 * [2]/[3] 平时只被 sys_thread_new 写，而 tcpip 线程没起，运行时恒为 0。 */
extern volatile unsigned int g_lwip_stage[8];

/* §859: 软件 wrap 计数管理帧 RX 路径（比 JTAG 硬件断点可靠）。
 * sta_recv_mgmt 是窗口化库函数；wrap 透传全部 6 个寄存器参数。
 * 复用 g_lwip_stage[4] 高 16 位计数（低 16 位送 send_mgmt 返回），避免新增 BSS
 * （新增 BSS 会破坏脆弱的同步扫描布局，见 §860）。 */
extern volatile unsigned int g_lwip_stage[8];
extern void *__real_sta_recv_mgmt(void *, void *, void *, void *, void *, void *);
void *__wrap_sta_recv_mgmt(void *a, void *b, void *c, void *d, void *e, void *f)
{
    extern volatile unsigned int g_s3_mgmt_diag[4];
    g_s3_mgmt_diag[3] = g_s3_mgmt_diag[3] + 1u;
    g_lwip_stage[4] += 0x10000u;   /* 高 16 位 = sta_recv_mgmt 调用数 */
    return __real_sta_recv_mgmt(a, b, c, d, e, f);
}

/* §2257 ★ 独立、可靠的 mgmt 诊断（不与其他模块共用）：
 *   [0] send_mgmt 总调用  [1] subtype 位图（bit0=auth bit1=assoc_req bit2=disassoc）
 *   [2] 最后一次 subtype  [3] sta_recv_mgmt 调用数
 * 之前复用的 g_lwip_stage[2]/[3]/[4] 会被 sys_arch.c 用线程指针覆盖
 * （`g_lwip_stage[3] = (unsigned int)thread_arg`），结论不可信。 */
volatile unsigned int g_s3_mgmt_diag[4] = { 0u, 0u, 0u, 0u };
volatile unsigned int g_s3_auth_frm[8] = { 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u };

/* §3310 AUTH 发送后的信道门/延迟队列取证要用串口（本文件后面也用到）。 */
extern int s3_ets_printf(const char *fmt, ...);

/* 格式串放 .flash.rodata（默认 .rodata 会落进 DRAM，而 DRAM 已到上限）。 */
__attribute__((section(".flash.rodata")))
static const char f_chf[] = "[chf] h=%u c=%u\n";

extern void *__real_ieee80211_send_mgmt(void *buf, int subtype, int extra);
void *__wrap_ieee80211_send_mgmt(void *buf, int subtype, int extra)
{
    g_s3_mgmt_diag[0] = g_s3_mgmt_diag[0] + 1u;
    g_s3_mgmt_diag[2] = (unsigned int)subtype;
    /* §3419 ★ 入口打印：确认库到底有没有经过本 wrapper 发 assoc。 */
    {
        static unsigned int sw_n = 0u;
        if (sw_n < 12u) {
            sw_n++;
            s3_ets_printf("[sw] n=%u t=%x b=%x\n",
                          sw_n, (unsigned int)subtype, (unsigned int)(unsigned long)buf);
        }
    }
    if (subtype == 176 || subtype == 0xb0) { g_s3_mgmt_diag[1] |= 1u; }
#ifdef S3_BLOCK_AUTH_TX
    /* §2603 ★★★★★★★★ **干净版判决实验：只拦 AUTH 发送，不改扫描。**
     *
     * 用户提问："是不是 RX 依赖 TX 的正确性？"
     * §197 的"去掉 BSS 播种"版本把**扫描**也一起去掉了（`ap found=0`），
     * 无法区分"RX 被 TX 阻塞"与"RX 从未上线"。
     *
     * 这里保留播种与扫描（RX 正常上线），**只让 AUTH 帧发不出去**：
     * 库拿不到帧 ⇒ 不会有任何 802.11 发送；
     * 但扫描流程、RF 调谐、RX 全部照常。
     *
     * 判据：RX 环里能否收到信标。
     *   能收到 ⇒ 确实是"TX 把 RX 拖坏了" ⇒ **用户假设成立**；
     *   仍为 0 ⇒ RX 自身没工作 ⇒ 假设否证。 */
    if (subtype == 176 || subtype == 0xb0) {
        g_s3_mgmt_diag[3] = g_s3_mgmt_diag[3] + 1u;   /* 拦截次数 */
        return (void *)0;
    }
#endif
    if (subtype == 0 || subtype == 32 || subtype == 0x20) {
        g_s3_mgmt_diag[1] |= 2u;
        /* §3420 ★★★★★ **assoc request 必带 Supported Rates IE。**
         *
         * §3419 实测（真板 `[sw]`）：库发 assoc request 时传的 **subtype 是 0**，
         * 不是 32（`ieee80211_send_mgmt` 0x420312c1 里 `beqz a3` 与
         * `beqi a3,32` 两个分支都进 `assoc_req_construct`）。
         * 原来只判 32/0x20 ⇒ 注入代码从未执行，帧里始终没有 rates IE。
         *
         * `ieee80211_add_rates(dst, node+115)`(0x4202ec3c)：
         *     n = *(u8*)(node+115);   if (n == 0) return dst;
         * ⇒ 端口伪造的 node 该计数恒 0，assoc 帧 SSID 后面直接就是 RSN
         *   （`[tb] … 30 14 01 00`）。802.11 规定 assoc request 必带
         *   Supported Rates，AP 会静默丢弃 ⇒ assoc response 永不到。
         *
         * 在**构造函数被调用前**这一格写进去，才是库真正会读的时机。 */
        {
            unsigned long np = (unsigned long)buf;
            if (np >= 0x3f000000ul && np < 0x40000000ul) {
                volatile unsigned char *n = (volatile unsigned char *)buf;
                unsigned long bp = *(volatile unsigned long *)(void *)buf; /* ni_bss */
                n[115] = 8u;
                n[116] = 0x82u; n[117] = 0x84u;
                n[118] = 0x8bu; n[119] = 0x96u;
                n[120] = 0x0cu; n[121] = 0x12u;
                n[122] = 0x18u; n[123] = 0x24u;
                /* §3420 ★ **还要让帧缓冲按 rates 扩出来。**
                 * `ieee80211_assoc_req_construct` 的尺寸预算
                 * （0x4202f4be）读的是 **bss+0x169**：
                 *     n = *(u8*)(bss + 0x169);
                 *     len = (n >= 8) ? (n == 8 ? 54 : n + 46) : n + 46;
                 * 端口伪造的 bss 该字节是 0 ⇒ 只按 44 字节分配，
                 * 补进去的 10 字节 IE 会写到缓冲之外。
                 * 把它也设成 8（len 变 54，实际只用 52），两边一致。 */
                if (bp >= 0x3f000000ul && bp < 0x40000000ul) {
                    *(volatile unsigned char *)(void *)(bp + 0x169ul) = 8u;
                }
                s3_ets_printf("[sg] assoc ni=%x rt=%x st=%x bs=%x\n",
                              (unsigned)np, (unsigned)n[115],
                              (unsigned)*(volatile unsigned char *)(np + 152ul),
                              (unsigned)bp);
            }
        }
    }
    if (subtype == 160 || subtype == 0xa0) { g_s3_mgmt_diag[1] |= 4u; }
    g_lwip_stage[2]++;                       /* mgmt 帧发送总次数 */
    if (subtype == 176 || subtype == 0xb0) {
        /* §2537 ★★★★★ **把库自己构造的 AUTH 帧字节原样存下来。**
         *
         * §2536 已确认：这 2 个 AUTH 是**库自己**发的（端口的手工 connect
         * 路径全是死代码）。既然库主动发了 AUTH 而 AP 不回应，
         * 最便宜的一步就是**看看库构造的帧到底对不对** —— 这一步从未做过。
         *
         * AUTH 帧只有 30 字节：
         *   +0  FC = B0 00        +4  addr1 = AP BSSID
         *   +10 addr2 = STA       +16 addr3 = AP BSSID
         *   +24 auth 算法(2B)=0   +26 auth 序号(2B)=1   +28 状态码(2B)=0
         * 存前 8 个字（32 字节）到 g_s3_auth_frm[]。
         *
         * 注意：这里 dump 的是 `buf`，它是**库的帧缓冲**（可能就是 eb）。
         * 若 `buf` 不是指向 802.11 帧头，dump 出来会明显不像帧，
         * 那本身也是一个重要信息（说明 wrapper 拿到的不是帧首）。 */
        {
            extern volatile unsigned int g_s3_auth_frm[8];
            if (buf != (void *)0) {
                volatile unsigned int *bw = (volatile unsigned int *)buf;
                unsigned int q;
                for (q = 0u; q < 8u; q++) { g_s3_auth_frm[q] = bw[q]; }
            }
        }
        /* §863: AUTH 构造瞬间记录 g_chm home/current，判定是否被 chm_is_at_home_channel
         * 延迟入队。打包进 stage[2] 高 16 位：bit16..23=home, bit24..31=current。 */
        unsigned int chmp = *(volatile unsigned int *)0x3fcef850u;
        unsigned int home = chmp ? *(volatile unsigned char *)(chmp + 80u) : 0xffu;
        unsigned int cur  = chmp ? *(volatile unsigned char *)(chmp + 82u) : 0xffu;
        g_lwip_stage[2] |= (home << 16) | (cur << 24);
        /* §3700 ★★★★★ **AUTH 必须在目标 AP 的 6 信道上发出去。**
         *
         * §2498 的结论：目标 AP 一个信标都收不到（BSSID 命中 0），而
         * 我们自己发出去的 AUTH 又被本机收回来 684 次 ⇒ 射频根本不在 6
         * 信道，AUTH 在空口上没有对象。端口在 `s3_scan_iter` 里虽然每轮
         * 都 `set_channel_rfpll_freq(6)`（S3_RF_SWEEP_ONLY），但库的扫描
         * FSM 会把它改回去；这里在**帧真正交给库之前**再锁一次，
         * 并且把 chm 的 home/current 都写成 6 —— 两个动作缺一不可：
         *   · home/current 相等 ⇒ `chm_is_at_home_channel()` 为真，
         *     帧不会被塞进延迟队列；
         *   · RF PLL 真的调到 6 ⇒ AP 才听得到。
         * `set_channel_rfpll_freq` 被 --wrap 到 `__wrap_set_channel_rfpll_freq`
         * （会多打一行 `[rfpll]`，正好当作"这一枪打出去了"的判据）。 */
        {
            extern unsigned int set_channel_rfpll_freq(unsigned int ch);
            /* §3900 ★ **信道改用全信道扫描的实测结果**（`g_s3_ap_ch`，
             * 0 = 没扫到目标 AP ⇒ 保持原来的 ch6）。
             * 只写 chm 的 home/current（纯内存），不动 RF PLL —— §3701 已
             * 证明紧贴 send_mgmt 之前写 PLL 会让 AUTH 在 PLL 未稳定时发出，
             * 直接把 assoc 打回 0。RF 由扫描循环的 `phy_set_freq` 负责。 */
            extern volatile unsigned int g_s3_ap_ch;
            /* §4440 ★★★★★ **优先采用端口直连路径锁定的目标信道。**
             *
             * 这里原来无条件按 `g_s3_ap_ch`（扫描命中）重写 chm
             * home/current —— 真板命中把目标 BSSID/SSID 记到了 ch12，
             * 于是端口在 `s3_d6_auth_once()` 里钉的 ch6 在提交瞬间被
             * 覆盖成 12（`[chf] h=12 c=12` / `[t7] ch=12`）。端口直连路径
             * 现在把目标信道写进 `g_s3_lock_ch`（`s3_pin_chan()`），
             * wrapper 以它为准；只有未锁定时才回落到扫描命中。 */
            extern volatile unsigned int g_s3_lock_ch;
            unsigned int ach = g_s3_lock_ch;

            if (ach < 1u || ach > 13u) { ach = g_s3_ap_ch; }
            /* §4483 ★★★★★ **未锁定且未命中时不再硬编码 ch6。**
             *
             * 原来这里是 `(g_s3_ap_ch ? g_s3_ap_ch : 6u)`：开机播种连接链
             * 发第一条 AUTH 时既没有扫描命中也没有端口锁，于是被钉在 ch6
             * （真板 `[chf] h=6 c=6`），而目标实际在 ch13 ⇒ 这一枪白打。
             * 现在只有"已锁定/已命中"（1..13）才写 chm 的 home/current；
             * 未锁定时保持库自己的信道，`[chf]` 打印 chm 的**回读值**，
             * 不再谎报 6。命中后 `s3_pin_chan()` 会重钉（§4440），这个
             * wrapper 在提交前再写一次。 */
            if (ach >= 1u && ach <= 13u && chmp) {
                *(volatile unsigned char *)(chmp + 80u) = (unsigned char)ach;
                *(volatile unsigned char *)(chmp + 82u) = (unsigned char)ach;
            }
            /* §3701 ★★★★★ **assoc 回归根因（真板取证）：这一枪不能在这里打。**
             *
             * `set_channel_rfpll_freq(6)` 只写 RF PLL，**不等调谐/校准完成**。
             * 它紧贴 `__real_ieee80211_send_mgmt()` 之前执行 ⇒ AUTH 帧在
             * PLL 尚未稳定时就被 MAC 发了出去（AUTH 30 字节 @1Mbps ≈ 300us，
             * 与 PLL/信道滤波器建立时间同量级）⇒ AP 收不到，本机也收不到
             * 自己的回环。
             *
             * 真板对照（同一块板、同一 AP）：
             *   · 46bab96（**没有**这次 rfpll 调用）cap-a9-2.txt：AUTH 之后
             *     `[z]7 d 7 4 1`（auth=1，AP 回了 AUTH response）→ `[z]5` →
             *     `recv assoc` → `start 10s connect timer`；
             *   · 3dc4980（**有**这次调用）cap-eb.txt：每次 AUTH 前都有
             *     `[rfpll] #11 ch=6` / `[chf] h=6 c=6`，而 `[z]7 5 4 1 0`
             *     （auth=**0**）⇒ AUTH response 一次都没到，库的 FSM 只好
             *     退回扫描 ⇒ assoc 从未发出。
             * 所以回归不是 20e420d 那三处（它们只影响"收到帧之后怎么处理"，
             * 而这里连 AUTH response 都没收到），就是这次 rfpll 写。
             *
             * 修法：**保留** chm 的 home/current=6 修正（纯内存写，让
             * `chm_is_at_home_channel()` 为真、帧不进延迟队列），把
             * 会动射频的 PLL 写挪到编译开关后面，默认不打。
             * 需要时用 `-DS3_CHF_RFPLL` 打开（打开后复现 assoc 回归）。 */
#ifdef S3_CHF_RFPLL
            if (ach >= 1u && ach <= 13u) { (void)set_channel_rfpll_freq(ach); }
#else
            (void)set_channel_rfpll_freq;
#endif
            /* §4483 打印 chm 的**回读值**：未锁定时就是库当前的信道，
             * 不再用 `ach` 替库撒谎（那正是 [chf] h=6 的来源）。 */
            home = chmp ? *(volatile unsigned char *)(chmp + 80u) : 0u;
            cur  = chmp ? *(volatile unsigned char *)(chmp + 82u) : 0u;
            g_lwip_stage[2] = (g_lwip_stage[2] & 0xffffu) | (home << 16) | (cur << 24);
            s3_ets_printf(f_chf, home, cur);
        }
        g_lwip_stage[3] |= 0x1u;  /* auth */
    }
    else if (subtype == 32 || subtype == 0x20) { g_lwip_stage[3] |= 0x2u; } /* assoc_req */
    else if (subtype == 160 || subtype == 0xa0) { g_lwip_stage[3] |= 0x4u; } /* disassoc */
    {
        void *ret = __real_ieee80211_send_mgmt(buf, subtype, extra);
        g_lwip_stage[4] = (g_lwip_stage[4] & 0xffff0000u) | ((unsigned int)(unsigned long)ret & 0xffffu);   /* 低16=send_mgmt 返回；高16=sta_recv_mgmt 计数 */
        if (subtype == 176 || subtype == 0xb0) {
            /* §3310 **AUTH 是否真的进到 ic_tx_pkt。**
             * `g_s3_diag[5]` 在 `__wrap_ic_tx_pkt` 里自增；这里打出发送
             * 前后的差，就能把"send_mgmt 返回 0"和"帧真的交给 MAC"区分开。
             * 同时读 `ic+0x1a4`（信道门为假时 AUTH 会被挂在这里的延迟队列），
             * h=0 表示根本没有入队、帧已经走了 ic_tx_pkt。
             * 只打前 4 次，避免深上下文里刷串口影响时序。 */
            extern unsigned char g_ic[];
            extern volatile unsigned int g_s3_diag[];
            static unsigned int s_atx_n = 0u;
            if (s_atx_n < 4u) {
                unsigned int hd = *(volatile unsigned int *)(void *)
                                  ((unsigned int)g_ic + 0x1a4u);
                s_atx_n++;
                s3_ets_printf("[atx] r=%d tx=%u h=%x\n",
                              (int)(unsigned long)ret, g_s3_diag[5], hd);
            }
        }
        return ret;
    }
}

static err_t c6_lwip_linkoutput(struct netif *nif, struct pbuf *p)
{
    (void)nif;
    g_lwip_stage[5]++;            /* linkoutput 调用次数（DHCP Discover 等） */
    if (p == 0) {
        return ERR_ARG;
    }
    /* LWIP_NETIF_TX_SINGLE_PBUF=1 保证了这里 p 是单块连续 buffer */
    {
        int tr = esp_wifi_internal_tx(C6_WIFI_IF_STA, p->payload, (unsigned short)p->tot_len);
        g_lwip_stage[7] = (unsigned int)tr;   /* §849: 最近一次 TX 返回码；0=成功 */
        if (tr != 0) {
            return ERR_IF;
        }
    }
    return ERR_OK;
}

static err_t c6_lwip_netif_init_cb(struct netif *nif)
{
    nif->name[0] = 's';
    nif->name[1] = 't';
    nif->output     = etharp_output;      /* IP 包 → 找 MAC → linkoutput */
    nif->linkoutput = c6_lwip_linkoutput; /* 真正发一帧 802.3 */
    nif->mtu        = 1500;
    nif->hwaddr_len = 6;
    nif->flags      = NETIF_FLAG_BROADCAST | NETIF_FLAG_ETHARP | NETIF_FLAG_ETHERNET;
    return ERR_OK;
}

/* 收到一帧（由注册给 esp_wifi_internal_reg_rxcb 的回调转进来）。
 * buffer 是完整的 802.3 帧（从目的 MAC 开始），eb 是库自己的 buffer 句柄，
 * 处理完必须用 esp_wifi_internal_free_rx_buffer() 还回去。 */
int c6_lwip_rx(void *buffer, unsigned short len, void *eb)
{
    struct netif *nif = netif_default;
    struct pbuf *p;

    g_lwip_stage[6]++;            /* RX 回调被库调用次数 */
    if (nif != 0 && buffer != 0 && len != 0u) {
        p = pbuf_alloc(PBUF_RAW, len, PBUF_RAM);
        if (p != 0) {
            pbuf_take(p, buffer, len);
            if (tcpip_input(p, nif) != ERR_OK) {
                pbuf_free(p);
            }
        }
    }
    if (eb != 0) {
        esp_wifi_internal_free_rx_buffer(eb);
    }
    return 0;
}

/* 供 .c6 侧（经 w2c 壳）调用：起 lwIP、装 netif、注册 RX 回调。
 * mac 必须是真实 MAC（见 §203：假 MAC 会让 DHCP 身份不合法）。 */
extern int s3_ets_printf(const char *fmt, ...);
/* 阶段信标：DRAM 全局（RTC 慢速内存实测会被库/PHY 写坏，改用 DRAM，
 * 崩了以后 JTAG 直接 x/8xw g_lwip_stage 就能看走到哪一步）。 */
volatile unsigned int g_lwip_stage[8] = {0};
#define LWSTAGE(v) (g_lwip_stage[0] = (unsigned int)(v))
#define LWSTAGE2(i, v) (g_lwip_stage[i] = (unsigned int)(v))

int c6_lwip_start(const unsigned char *mac)
{
    static struct netif s_netif;
    struct netif *n;
    int i;

    LWSTAGE(0x201);
    /* §959 ★ 必须是 tcpip_init，不能是 lwip_init。
     *
     * lwipopts.h 里 NO_SYS=0、LWIP_SOCKET/LWIP_NETCONN 都开着，BSD socket 全走
     * netconn → tcpip_send_msg_wait_sem → tcpip_mbox，而 tcpip_mbox 只有
     * tcpip_init() 才会创建。原来这里调 lwip_init()，而整个镜像里**没有任何
     * 一处**调 tcpip_init —— 反汇编确认 `sys_thread_new` 的唯一调用点就在
     * `tcpip_init` 体内（0x420855a7），所以 tcpip 线程从来没起来过。
     * 后果：lwip_socket()/connect()/getaddrinfo() 没有线程可等，DHCP 也没人
     * 驱动。验收要的 DHCP 地址、TLS、HTTP 全都过不去。
     * tcpip_init 内部会自己调 lwip_init 并 sys_thread_new("tcpip")。 */
    tcpip_init(0, 0);
    LWSTAGE(0x202);
    /* NO_SYS=0：收包必须交给 tcpip 线程处理（`tcpip_input` 会把它塞进
     * tcpip 的邮箱）。之前这里传的是 `ethernet_input`，等于在 WiFi 的 RX
     * 回调上下文里**直接**跑 lwIP 的协议栈 —— 和 tcpip 线程并发访问同一批
     * 全局状态，轻则丢包乱序，重则把 pcb 链表踩坏（§220）。 */
    n = netif_add(&s_netif, 0, 0, 0, 0, c6_lwip_netif_init_cb, tcpip_input);
    LWSTAGE(0x203);
    if (n == 0) {
        return -1;
    }
    netif_set_default(n);
    for (i = 0; i < 6; i++) {
        n->hwaddr[i] = mac[i];
    }
    /* DHCP 拿地址；拿不到就退回静态（本函数返回后由调用方等待/超时） */
    netif_set_up(n);
    /* §843: dhcp_start() 先检查 netif_is_link_up()；只 set_up 不够，
     * link 位没置的话它进 INIT 状态等 dhcp_network_changed()，而 NO_SYS=0
     * 又没有 tcpip 线程驱动 → Discover 永远不发。这里直接置 link up。 */
    netif_set_link_up(n);
    LWSTAGE(0x204);
    /* DHCP 特意**推迟到关联成功之后**再启动（§253）：现在立刻 dhcp_start 会在
     * 发第一包时经过 esp_wifi_internal_tx → 库里的发送路径，而这时还没关联 AP，
     * 真板实测会卡在 dhcp_start 里出不来。 */
    LWSTAGE(0x205);
    /* 注册 RX 回调也推迟到关联之后（§260）：现在调
     * esp_wifi_internal_reg_rxcb 会在真板上直接崩——PC 跳进栈地址、a0=0。
     * 这一步同样依赖 WiFi 驱动已经 start 起来，早调就是踩未初始化的内部状态。 */
    LWSTAGE(0x206);
    return 0;
}

/* §960: dhcp_start 必须在 tcpip 线程里执行 —— 见 c6_lwip_start_dhcp 的说明。 */
static void c6_dhcp_start_cb(void *arg)
{
    /* 这一行只有在 tcpip 线程里才会打出来 ⇒ 它就是"回调真的在 tcpip 上下文跑了"
     * 的判据（AP 回来后串口应看到 `[lwip] dhcbcb`）。 */
    s3_ets_printf("[lwip] dhcbcb (in tcpip thread)\n");
    (void)dhcp_start((struct netif *)arg);
}

/* ---- §4013 GOT_IP：DHCP 拿到的地址 ----
 * DHCP OFFER/ACK 的落地判据是 netif 的地址从 0.0.0.0 变成实际地址。
 * 这里把首次观测到的地址记成点分十进制字符串 + 一份主机序整数：
 *   · 串口判据是 **`GOT_IP 192.168.68.120`**（只打一次，避免等 IP 的轮询刷屏）；
 *   · 整数给 win_island 判"要不要跑 HTTPS"（`c6_lwip_got_ip4()`）。
 * 用整数而不是指针，是因为 HTTPS 调用点在另一个函数里，不能依赖 netif 还活着。 */
volatile unsigned int g_s3_got_ip4 = 0u;   /* 主机序；0 = 还没拿到 */
static unsigned int s_got_ip_printed = 0u;

unsigned int c6_lwip_got_ip4(void)
{
    return g_s3_got_ip4;
}

/* 记录地址（并只打一次 GOT_IP）。返回 1 = 已有地址。 */
static int c6_lwip_note_ip(const ip4_addr_t *a)
{
    const u8_t *b;

    if (a == 0 || a->addr == 0u) {
        return 0;
    }
    b = (const u8_t *)(const void *)a;
    g_s3_got_ip4 = ((unsigned int)b[0] << 24) | ((unsigned int)b[1] << 16) |
                   ((unsigned int)b[2] << 8) | (unsigned int)b[3];
    if (s_got_ip_printed == 0u) {
        s_got_ip_printed = 1u;
        /* ★ 验收字符串，格式固定：`GOT_IP <a.b.c.d>`（DHCP 分配，!= 静态假设） */
        s3_ets_printf("GOT_IP %u.%u.%u.%u\n", b[0], b[1], b[2], b[3]);
    }
    return 1;
}

/* 关联成功之后再启动 DHCP（§253）。 */
int c6_lwip_start_dhcp(void)
{
    s3_ets_printf("[lwip] sd in\n");
    LWSTAGE(0x211);
    LWSTAGE2(1, 0x2111u);
    LWSTAGE(0x212);
    (void)esp_wifi_internal_reg_rxcb(C6_WIFI_IF_STA, (void *)c6_lwip_rx);
    LWSTAGE(0x213);
    if (netif_default == 0) {
        s3_ets_printf("[lwip] nonetif\n");
        return -1;
    }
    s3_ets_printf("[lwip] sd ok\n");
    /* §4013 ★★★★★ P2：把 `dhcp_start()` 真正投进 **tcpip 线程**。
     *
     * 历史两次来回（都在本函数里留了记录）：
     *   · §1501 用 `tcpip_callback`（阻塞版）→ tcpip 线程 prio 2 只能在我们
     *     让出时跑，我们又在等它返回 ⇒ `[wifi] 已关联` 之后再无输出；
     *   · §1514 干脆直调 `dhcp_start` → 绕开 tcpip 线程，DHCP 定时器没人驱动。
     * 现在条件变了：P0 把 WiFi 主任务栈降到 7168，tcpip 的 8192 真的建得出来
     * （`[lwip] tcpip=1`），所以**非阻塞版** `tcpip_try_callback` 才是正解 ——
     * 它只往 tcpip_mbox 投一条消息就返回，不会卡住 WiFi 主任务；
     * `dhcp_start` 在 tcpip 线程里跑，dhcp_fine_tmr/dhcp_coarse_tmr 由同线程
     * 的 `sys_timeouts` 驱动，不存在并发改同一份 dhcp 状态的问题。
     * 失败（mbox 满/线程不在）时返回非 0，调用方据此不再傻等 IP。 */
    if (tcpip_try_callback(c6_dhcp_start_cb, (void *)netif_default) != ERR_OK) {
        s3_ets_printf("[lwip] dhcp post 失败\n");
        return -1;
    }
    s3_ets_printf("[lwip] dhcp post ok\n");
    LWSTAGE(0x212);
    return 0;
}

/* §959: NO_SYS=0 下超时由 tcpip 线程自己驱动，**不能再从别的线程**调
 * sys_check_timeouts() —— 那会和 tcpip 线程并发改同一份 timer 链表。
 * 留这个空函数只是为了不动调用点。 */
void c6_lwip_poll(void)
{
}

/* ---- 等 DHCP 拿到地址（§215）------------------------------------------
 * WiFi 事件系统我们没接，所以"拿到 IP 没有"直接看 netif 的地址：DHCP 由
 * tcpip 线程驱动（§959），这里只定期让出 CPU 并检查地址。
 * 返回 1 = 拿到地址（非 0 且不是 0.0.0.0）。 */
extern unsigned int s3_w2c_task_delay(unsigned int ticks);
/* §4013 ★★★★★ P3：**DHCP 等待期必须泵 WiFi RX。**
 * 这个端口的收包不是中断驱动：帧要靠 `s3_wifi_isr_poll()` 主动去
 * `lmacProcessRxSucData`/`wdevProcessRxSucDataAll` 里取（wifi_glue.c:5606）。
 * 之前它只在 `s3_wifi_wait_connected` 和扫描驻留里被调，DHCP 等待循环只做
 * `s3_w2c_task_delay(1)` ⇒ OFFER/ACK 永远进不了 lwIP（/tmp/dhcp-plan.md 结论 3）。
 * 加在**同一任务上下文**里，和 EAPOL 握手复用同一个泵，不需要额外线程。 */
extern void s3_wifi_isr_poll(void);

int c6_lwip_wait_ip(int ms)
{
    int waited = 0;

    while (waited < ms) {
        if (netif_default != 0) {
            const ip4_addr_t *a = netif_ip4_addr(netif_default);

            if (c6_lwip_note_ip(a)) {
                return 1;
            }
        }
        s3_wifi_isr_poll();          /* 泵一帧 RX（DHCP OFFER/ACK 靠它进栈） */
        s3_w2c_task_delay(1u);
        waited = waited + 10;
    }
    return 0;
}

/* 打印当前地址（调试用） */
void c6_lwip_print_ip(void)
{
    LWSTAGE2(1, 0x2111u);
    if (netif_default == 0) {
        s3_ets_printf("[lwip] netif 不存在\n");
        return;
    }
    {
        const ip4_addr_t *a = netif_ip4_addr(netif_default);
        const ip4_addr_t *m = netif_ip4_netmask(netif_default);
        const ip4_addr_t *g = netif_ip4_gw(netif_default);
        const u8_t *ab = (const u8_t *)(const void *)a;
        const u8_t *mb = (const u8_t *)(const void *)m;
        const u8_t *gb = (const u8_t *)(const void *)g;

        /* 可能在 wait_ip 之后才被调用（或者 wait_ip 超时的那一路），
         * 这里补记一次，保证 `GOT_IP` 一定会打出来。 */
        (void)c6_lwip_note_ip(a);
        s3_ets_printf("[lwip] ip=%u.%u.%u.%u mask=%u.%u.%u.%u gw=%u.%u.%u.%u\n",
                   ab[0], ab[1], ab[2], ab[3], mb[0], mb[1], mb[2], mb[3],
                   gb[0], gb[1], gb[2], gb[3]);
    }
}
