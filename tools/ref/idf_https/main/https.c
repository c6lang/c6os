/* 参考实现：IDF 官方 WiFi + esp_http_client 取 https://www.qq.com
 * 目的：①证明这块板/这套 AP 能拿到页面（真板基准）；
 *      ②拿到 DNS/TLS/HTTP 的正确行为，作为 c6LOS 端口对照。 */
#include <string.h>
#include "esp_rom_regi2c.h"
#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/event_groups.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "esp_phy_init.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "nvs_flash.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"

#define WIFI_SSID "weforpay.com"
#define WIFI_PASS "weforpay"

static EventGroupHandle_t s_eg;
#define GOT_IP 0x01
#define FAILED 0x02
#define EV_SNAP_B 0x04

/* ===== 同锚点寄存器快照（IDF 参考侧）====================================
 *
 * 背景：c6LOS 侧在 `register_chipv7_phy()` 返回那一刻 dump 同一批寄存器，
 *       做逐位差分。项目历史上抄到的是一组「PHY 关闭之后」的终值，
 *       四次抄值全部失败 —— 所以采样点必须能证明当时 PHY 是开着还是关着。
 *
 * 本文件在两处采样，共用同一张地址表和同一段代码：
 *
 *   时刻 A：`esp_wifi_init()` 返回之后、`esp_wifi_start()` 之前
 *           （任务书要求的最自然点。IDF 的 PHY 由 WiFi blob 通过
 *             os_funcs->phy_enable 打开，`esp_wifi_init()` 里只做了
 *             `esp_phy_modem_init()`；这一份是否已 PHY-on 可以看
 *             0x60026014 的 bit 0..7/0x78078F，正好当判据。）
 *
 *   时刻 B：`WIFI_EVENT_STA_START` 处理函数入口、**尚未** `esp_wifi_connect()`
 *           （== PHY 初始化已完成、WiFi 还没开始关联。这是 IDF 侧最接近
 *             c6LOS「register_chipv7_phy() 返回那一点」的可挂位置。）
 *
 * 判读：`esp_phy_common_clock_enable()` 对 0x60026014 或 0x78078F，
 *       PHY-on 时约 0xFFFCE7BF；PHY-off 复位默认 0xFFFCE030。
 *
 * 直接按固定地址读，不依赖任何未声明的寄存器宏；每行 4 个值。 */
#define SNAP_N (9 + 9 + 41)

static const unsigned int s_snap_addr[SNAP_N] = {
    /* 0x60026000..0x60026020：SYSCON（modem 时钟门控、BB/MAC 复位、PHY 模块电源） */
    0x60026000u, 0x60026004u, 0x60026008u, 0x6002600cu, 0x60026010u,
    0x60026014u, 0x60026018u, 0x6002601cu, 0x60026020u,
    /* 0x60033000..0x60033020：WiFi MAC */
    0x60033000u, 0x60033004u, 0x60033008u, 0x6003300cu, 0x60033010u,
    0x60033014u, 0x60033018u, 0x6003301cu, 0x60033020u,
    /* 0x60008000..0x600080a0：RTC_CNTL（整块 41 个字，步长 4） */
    0x60008000u, 0x60008004u, 0x60008008u, 0x6000800cu, 0x60008010u,
    0x60008014u, 0x60008018u, 0x6000801cu, 0x60008020u, 0x60008024u,
    0x60008028u, 0x6000802cu, 0x60008030u, 0x60008034u, 0x60008038u,
    0x6000803cu, 0x60008040u, 0x60008044u, 0x60008048u, 0x6000804cu,
    0x60008050u, 0x60008054u, 0x60008058u, 0x6000805cu, 0x60008060u,
    0x60008064u, 0x60008068u, 0x6000806cu, 0x60008070u, 0x60008074u,
    0x60008078u, 0x6000807cu, 0x60008080u, 0x60008084u, 0x60008088u,
    0x6000808cu, 0x60008090u, 0x60008094u, 0x60008098u, 0x6000809cu,
    0x600080a0u,
};

/* 两份静态快照：A = esp_wifi_init() 之后，B = STA_START 入口（关联之前） */
static unsigned int s_snapA[SNAP_N];
static unsigned int s_snapB[SNAP_N];

static void snap_take(unsigned int *dst)
{
    int i;
    for (i = 0; i < SNAP_N; i++) {
        dst[i] = *(volatile unsigned int *)s_snap_addr[i];
    }
}

static void snap_dump(const char *tag, const char *when, const unsigned int *v)
{
    int i;
    printf("[snap] ==== %s: %s ====\n", tag, when);
    for (i = 0; i < SNAP_N; i += 4) {
        unsigned int a0 = s_snap_addr[i] & 0xfffffu;
        unsigned int a1 = s_snap_addr[i + 1] & 0xfffffu;
        unsigned int a2 = s_snap_addr[i + 2] & 0xfffffu;
        printf("[snap] %s %05x=%08x %05x=%08x %05x=%08x",
               tag, a0, v[i], a1, v[i + 1], a2, v[i + 2]);
        if (i + 3 < SNAP_N) {
            unsigned int a3 = s_snap_addr[i + 3] & 0xfffffu;
            printf(" %05x=%08x", a3, v[i + 3]);
        }
        printf("\n");
    }
}

/* ★ §2620 读 PHY 内部 I2C（regi2c）—— 唯一能触及模拟侧的手段 */
/* §2669 ★★★★★★★★★ **验证测量方法本身**：在 IDF（能正常工作）上做与
 * c6LOS 端口完全相同的"RX 描述符 owner 统计"。
 *
 * 若 IDF 上 owner 会翻转、长度会变化 ⇒ 我们的测量方法是对的，
 *   c6LOS 上"owner 恒为 1、零帧"就是**真的收不到**；
 * 若 IDF 上也恒为 1 ⇒ 测量方法错了，之前所有"收不到"的结论都要推翻。 */
/* §2682 与 c6LOS 端口**完全相同**的"抓有效缓冲区"逻辑。 */
unsigned char g_idf_buf[216];
static volatile unsigned bp_addr, bp_len, bp_n;
/* §2737 ★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★
 * **把 IDF 存在 NVS 里的 PHY 校准数据读出来打印**。
 * 1904 字节 = version[4] + mac[6] + opaque[1894]。
 * 这是 IDF 与本端口**唯一还没被比对过的东西**：
 * 校准产生的 DC offset / IQ imbalance / 增益表系数全在这里面。
 * 若差异明显，就可以把它直接硬编码进 c6LOS 的 g_phy_cal，
 * 用 PARTIAL 模式复用 IDF 的校准结果。 */
static void caldump(void)
{
    esp_phy_calibration_data_t *c = (esp_phy_calibration_data_t *)calloc(1, sizeof(esp_phy_calibration_data_t));
    if (!c) { printf("[cal] alloc fail\n"); return; }
    esp_err_t e = esp_phy_load_cal_data_from_nvs(c);
    printf("[cal] load_from_nvs rc=%d size=%u\n", e, (unsigned)sizeof(esp_phy_calibration_data_t));
    if (e == ESP_OK) {
        const uint8_t *p = (const uint8_t *)c;
        printf("[cal] version=%02x%02x%02x%02x mac=%02x:%02x:%02x:%02x:%02x:%02x\n",
               p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9]);
        for (unsigned i = 0; i < sizeof(esp_phy_calibration_data_t); i += 16) {
            printf("[cal]%04x:", i);
            for (unsigned j = 0; j < 16 && i + j < sizeof(esp_phy_calibration_data_t); j++) {
                printf(" %02x", p[i + j]);
            }
            printf("\n");
        }
    }
    free(c);
}

/* §2707 ★★★★★ **让 IDF 自己把收到的帧字节打出来**，
 * 用于判断"从描述符缓冲读帧"这个方法本身对不对。 */
static volatile int g_promisc_n;
static void promisc_cb(void *buf, wifi_promiscuous_pkt_type_t type)
{
    const wifi_promiscuous_pkt_t *p = (const wifi_promiscuous_pkt_t *)buf;
    if (g_promisc_n < 3) {
        int n = g_promisc_n;
        g_promisc_n = n + 1;
        printf("[promisc%d] type=%d sig_len=%d rate=%d  hdr: %02x %02x %02x %02x | %02x %02x %02x %02x %02x %02x %02x %02x\n",
               n, (int)type, p->rx_ctrl.sig_len, p->rx_ctrl.rate,
               p->payload[0], p->payload[1], p->payload[2], p->payload[3],
               p->payload[4], p->payload[5], p->payload[6], p->payload[7],
               p->payload[8], p->payload[9], p->payload[10], p->payload[11]);
    }
}

/* §2697 ★★★★★ IDF 侧：周期性采样 RX DMA 相关寄存器，
 * 重点是 0x6003308C（RX 当前描述符指针）会不会变成 0。 */
volatile unsigned g_idf_stat[8];
static void rxstat_task(void *arg)
{
    (void)arg;
    for (;;) {
        unsigned nx = *(volatile unsigned int *)(void *)0x6003308Cu;
        unsigned hb = *(volatile unsigned int *)(void *)0x60033088u;
        unsigned dm = *(volatile unsigned int *)(void *)0x60035128u;
        g_idf_stat[0]++;                 /* 采样次数 */
        if (nx == 0u) { g_idf_stat[1]++; }
        else          { g_idf_stat[2]++; }
        g_idf_stat[3] = nx;              /* 最近值 */
        g_idf_stat[4] = hb & 0xFFFFFu;   /* 环基址低 20 位 */
        g_idf_stat[5] = dm;              /* hal_mac_is_dma_enable 读的寄存器 */
        vTaskDelay(1);
    }
}

static void rxbuf_grab(void)
{
    unsigned hb = *(volatile unsigned int *)(void *)0x60033088u;
    unsigned dd = 0x3FC00000u | (hb & 0xFFFFFu);
    int i;
    for (i = 0; i < 8; i++) {
        volatile unsigned *d;
        unsigned c, b, n, l;
        if (dd < 0x3fc88000u || dd >= 0x3fcf0000u) { break; }
        d = (volatile unsigned *)(void *)dd;
        c = d[0]; b = d[1]; n = d[2];
        l = (c >> 12) & 0xFFFu;
        if (l > 40u && l < 1600u && b >= 0x3fc88000u && b < 0x3fcf0000u) {
            bp_addr = b; bp_len = l; bp_n++;
            /* 把前 216 字节抄到静态数组，供外部读取 */
            {
                volatile unsigned char *sp = (volatile unsigned char *)b;
                int k;
                for (k = 0; k < 216; k++) { g_idf_buf[k] = sp[k]; }
            }
            return;
        }
        if (n == dd || n == 0u) { break; }
        dd = n;
    }
}

static void rxdesc_dump(const char *tag)
{
    unsigned head = *(volatile unsigned int *)(void *)0x60033088u;
    unsigned base = 0x3FC00000u | (head & 0xFFFFFu);
    int i;
    printf("[d] %s: 0x60033088=%08x base=%08x\n", tag, head, base);
    {
        unsigned dd = base, nd = 0;
        while (nd < 40) {
            volatile unsigned int *d = (volatile unsigned int *)(void *)dd;
            unsigned c = d[0], buf = d[1], nx = d[2];
            unsigned len = (c >> 12) & 0xFFFu;
            printf("[d]   d%u ctrl=%08x owner=%u len=%u suc_eof=%u buf=%08x next=%08x",
                   nd, c, (c >> 31) & 1u, len, (c >> 30) & 1u, buf, nx);
            if (len >= 30 && len <= 1200 && buf >= 0x3FC00000u && buf < 0x3FD00000u) {
                volatile unsigned char *b = (volatile unsigned char *)buf;
                printf(" : %02x%02x%02x%02x %02x%02x%02x%02x %02x%02x %02x%02x%02x%02x%02x%02x",
                       b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9],
                       b[10], b[11], b[12], b[13], b[14], b[15]);
            }
            printf("\n");
            nd++;
            if (nx == dd || nx < 0x3FC00000u || nx >= 0x3FD00000u) { printf("[d]   (终止) 描述符总数=%u\n", nd); break; }
            dd = nx;
        }
    }
}

/* §2771 ★ MAC/RX 寄存器真值对照：c6LOS 侧已经量过这些地址，
 * 但从来没有在**同一块板、同一个固件正常工作**的时刻读到过 IDF 的值。
 * 这里在 STA_START(关联前)、GOT_IP(关联后) 以及收帧期间各打一遍。 */
static void macreg_dump(const char *tag)
{
    printf("[mreg] %s: 3c34=%08x 3c38=%08x 3c24=%08x 3c00=%08x 3c3c=%08x\n", tag,
           *(volatile unsigned *)(void *)0x60033C34u,
           *(volatile unsigned *)(void *)0x60033C38u,
           *(volatile unsigned *)(void *)0x60033C24u,
           *(volatile unsigned *)(void *)0x60033C00u,
           *(volatile unsigned *)(void *)0x60033C3Cu);
    printf("[mreg] %s: 3c5c=%08x 3c60=%08x 3c64=%08x 3080=%08x 3084=%08x\n", tag,
           *(volatile unsigned *)(void *)0x60033C5Cu,
           *(volatile unsigned *)(void *)0x60033C60u,
           *(volatile unsigned *)(void *)0x60033C64u,
           *(volatile unsigned *)(void *)0x60033080u,
           *(volatile unsigned *)(void *)0x60033084u);
    printf("[mreg] %s: 3088=%08x 308c=%08x 3090=%08x 3094=%08x 3098=%08x 35128=%08x\n", tag,
           *(volatile unsigned *)(void *)0x60033088u,
           *(volatile unsigned *)(void *)0x6003308Cu,
           *(volatile unsigned *)(void *)0x60033090u,
           *(volatile unsigned *)(void *)0x60033094u,
           *(volatile unsigned *)(void *)0x60033098u,
           *(volatile unsigned *)(void *)0x60035128u);
    {
        extern int phy_get_cca(void);
        printf("[mreg] %s: cca=%d\n", tag, phy_get_cca());
    }
}

static void regi2c_dump(void)
{
    static const unsigned char blk[6] = { 0x63, 0x66, 0x06, 0x00, 0x60, 0x05 };
    for (int b = 0; b < 6; b++) {
        printf("[r2c] blk=%02x:", (unsigned)blk[b]);
        for (int r = 0; r < 16; r++) {
            printf(" %02x", (unsigned)esp_rom_regi2c_read(blk[b], 0, (uint8_t)r));
        }
        printf("\n");
    }
}

static void h(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        /* 时刻 B：PHY 已初始化完成（esp_wifi_start 内部已 enable），
         * 但还没有调 esp_wifi_connect()，即"关联开始之前"。 */
        snap_take(s_snapB);
        xEventGroupSetBits(s_eg, EV_SNAP_B);
        rxdesc_dump("STA_START(关联前)");
        macreg_dump("STA_START(关联前)");
        esp_wifi_set_promiscuous_rx_cb(promisc_cb);
        esp_wifi_set_promiscuous(true);
        printf("[w] STA_START -> connect (promisc on)\n");
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        static int n;
        wifi_event_sta_disconnected_t *d = (wifi_event_sta_disconnected_t *)data;
        n++;
        printf("[w] DISCONNECTED reason=%d n=%d\n", d->reason, n);
        if (n < 10) { esp_wifi_connect(); }
        else { xEventGroupSetBits(s_eg, FAILED); }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = (ip_event_got_ip_t *)data;
        printf("[w] GOT_IP " IPSTR " gw " IPSTR "\n", IP2STR(&e->ip_info.ip), IP2STR(&e->ip_info.gw));
        rxdesc_dump("GOT_IP(已关联)");
        macreg_dump("GOT_IP(已关联)");
        caldump();
        rxbuf_grab();
        xEventGroupSetBits(s_eg, GOT_IP);
    }
}

/* TLS 需要大栈：默认 main 任务 3584 字节必然 stack overflow（真板已实测）。 */
static void https_task(void *arg)
{
    (void)arg;
    int total = 0, rd;
    char buf[257];
    esp_http_client_config_t cfg;
    esp_http_client_handle_t c;

    printf("[https] GET https://www.qq.com ...\n");
    memset(&cfg, 0, sizeof(cfg));
    cfg.url = "https://www.qq.com";
    cfg.crt_bundle_attach = esp_crt_bundle_attach;
    cfg.timeout_ms = 20000;
    c = esp_http_client_init(&cfg);
    if (c == NULL) { printf("[https] init failed\n"); vTaskDelete(NULL); return; }
    {
        /* 流式：open + fetch_headers + read，才能拿到正文（perform 会把正文读完丢掉） */
        if (esp_http_client_open(c, 0) != ESP_OK) {
            printf("[https] open failed\n");
        } else {
            int hlen = esp_http_client_fetch_headers(c);
            printf("[https] status=%d content_len=%lld hdr=%d\n",
                   esp_http_client_get_status_code(c),
                   (long long)esp_http_client_get_content_length(c), hlen);
            while ((rd = esp_http_client_read(c, buf, 256)) > 0 && total < 1024) {
                buf[rd] = 0;
                if (total < 300) { printf("%s", buf); }
                total += rd;
            }
            printf("\n[https] OK body=%d bytes\n", total);
        }
    }
    macreg_dump("HTTPS_DONE(收帧之后)");
    esp_http_client_cleanup(c);
    printf("[https] done\n");
    vTaskDelete(NULL);
}

/* §2545 ★★★★★ **采样 MAC 中断事件寄存器 `0x60033C3C`。**
 *
 * c6LOS 侧实测：每次发送后该寄存器稳定读到 `0x00000080`（bit 7），
 * 而且**从不清零**；IDF 在已连接状态下读到 0。
 *
 * 但中断使能掩码 `0x60033C38` 里 **bit7 并没有被使能**，
 * 所以还不能断定它是"被处理的 TX-done 事件"——也可能只是状态位。
 *
 * 本采样器在 IDF 侧做同样的事：后台任务紧凑采样，
 * 记录按位或、非 0 次数、低 16 位直方图，最后打印。
 * 结果将决定 bit7 是"状态位"还是"我们这边的异常"。 */
static volatile unsigned int s_ev_or, s_ev_nz;
static volatile unsigned int s_ev_hist[16];
static void ev_sampler(void *arg)
{
    (void)arg;
    volatile unsigned int *evp = (volatile unsigned int *)0x60033C3C;
    int n;
    for (n = 0; n < 4000000; n++) {
        unsigned int v = *evp;
        if (v != 0u) {
            int b;
            s_ev_nz = s_ev_nz + 1u;
            s_ev_or = s_ev_or | v;
            for (b = 0; b < 16; b++) {
                if ((v & (1u << b)) != 0u) { s_ev_hist[b] = s_ev_hist[b] + 1u; }
            }
        }
    }
    printf("[ev] or=%08x nz=%u\n", s_ev_or, s_ev_nz);
    printf("[ev] hist:");
    { int b; for (b = 0; b < 16; b++) { printf(" %u", (unsigned)s_ev_hist[b]); } }
    printf("\n[ev] 0x60033C38(mask)=%08x\n",
           *(volatile unsigned int *)0x60033C38);
    vTaskDelete(NULL);
}

void app_main(void)
{
    xTaskCreate(rxstat_task, "rxstat", 3072, NULL, 5, NULL);

    esp_err_t r = nvs_flash_init();
    EventBits_t b;

    if (r == ESP_ERR_NVS_NO_FREE_PAGES || r == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase(); nvs_flash_init();
    }
    s_eg = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    {
        wifi_init_config_t ic = WIFI_INIT_CONFIG_DEFAULT();
        ESP_ERROR_CHECK(esp_wifi_init(&ic));
    }
    /* 时刻 A：esp_wifi_init() 已返回，esp_wifi_start() 还没调。
     * 此时 0x60026014 若仍是 0xFFFCE030（bit0..7/0x78078F 为 0），
     * 说明 IDF 的 PHY 是到 esp_wifi_start() 才 enable 的，
     * 差分应以时刻 B 为准。 */
    snap_take(s_snapA);
    snap_dump("A", "esp_wifi_init() returned, before esp_wifi_start()", s_snapA);

    ESP_ERROR_CHECK(esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID, h, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, h, NULL, NULL));
    {
        wifi_config_t wc;
        memset(&wc, 0, sizeof(wc));
        strcpy((char *)wc.sta.ssid, WIFI_SSID);
        strcpy((char *)wc.sta.password, WIFI_PASS);
        wc.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
        ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wc));
    }
    ESP_ERROR_CHECK(esp_wifi_start());

    /* 时刻 B 已在 STA_START 处理函数里（esp_wifi_connect 之前）采好；
     * 这里只等它出现后再打印，避免在事件任务栈上做 printf。 */
    xEventGroupWaitBits(s_eg, EV_SNAP_B, pdFALSE, pdFALSE, pdMS_TO_TICKS(2000));
    snap_dump("B", "STA_START entry, before esp_wifi_connect()", s_snapB);
    regi2c_dump();

    b = xEventGroupWaitBits(s_eg, GOT_IP | FAILED, pdFALSE, pdFALSE, pdMS_TO_TICKS(30000));
    if ((b & GOT_IP) == 0) { printf("[w] 关联/取 IP 失败\n"); return; }
    xTaskCreate(ev_sampler, "evs", 4096, NULL, 3, NULL);
    xTaskCreate(https_task, "https", 16384, NULL, 5, NULL);
    vTaskDelay(pdMS_TO_TICKS(60000));
}
