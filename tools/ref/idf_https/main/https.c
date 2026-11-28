/* 参考实现：IDF 官方 WiFi + esp_http_client 取 https://www.qq.com
 * 目的：①证明这块板/这套 AP 能拿到页面（真板基准）；
 *      ②拿到 DNS/TLS/HTTP 的正确行为，作为 c6LOS 端口对照。 */
#include <string.h>
#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/event_groups.h"
#include "esp_system.h"
#include "esp_wifi.h"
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

static void h(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        printf("[w] STA_START -> connect\n");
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

    b = xEventGroupWaitBits(s_eg, GOT_IP | FAILED, pdFALSE, pdFALSE, pdMS_TO_TICKS(30000));
    if ((b & GOT_IP) == 0) { printf("[w] 关联/取 IP 失败\n"); return; }
    xTaskCreate(ev_sampler, "evs", 4096, NULL, 3, NULL);
    xTaskCreate(https_task, "https", 16384, NULL, 5, NULL);
    vTaskDelay(pdMS_TO_TICKS(60000));
}
