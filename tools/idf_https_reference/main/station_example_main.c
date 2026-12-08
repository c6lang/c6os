/* WiFi station Example

   This example code is in the Public Domain (or CC0 licensed, at your option.)

   Unless required by applicable law or agreed to in writing, this
   software is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
   CONDITIONS OF ANY KIND, either express or implied.
*/
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/event_groups.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"

#include "lwip/err.h"
#include "lwip/sys.h"
#include "esp_rom_sys.h"

/* The examples use WiFi configuration that you can set via project configuration menu

   If you'd rather not, just change the below entries to strings with
   the config you want - ie #define EXAMPLE_WIFI_SSID "mywifissid"
*/
#define EXAMPLE_ESP_WIFI_SSID      CONFIG_ESP_WIFI_SSID
#define EXAMPLE_ESP_WIFI_PASS      CONFIG_ESP_WIFI_PASSWORD
#define EXAMPLE_ESP_MAXIMUM_RETRY  CONFIG_ESP_MAXIMUM_RETRY

#if CONFIG_ESP_STATION_EXAMPLE_WPA3_SAE_PWE_HUNT_AND_PECK
#define ESP_WIFI_SAE_MODE WPA3_SAE_PWE_HUNT_AND_PECK
#define EXAMPLE_H2E_IDENTIFIER ""
#elif CONFIG_ESP_STATION_EXAMPLE_WPA3_SAE_PWE_HASH_TO_ELEMENT
#define ESP_WIFI_SAE_MODE WPA3_SAE_PWE_HASH_TO_ELEMENT
#define EXAMPLE_H2E_IDENTIFIER CONFIG_ESP_WIFI_PW_ID
#elif CONFIG_ESP_STATION_EXAMPLE_WPA3_SAE_PWE_BOTH
#define ESP_WIFI_SAE_MODE WPA3_SAE_PWE_BOTH
#define EXAMPLE_H2E_IDENTIFIER CONFIG_ESP_WIFI_PW_ID
#endif
#if CONFIG_ESP_WIFI_AUTH_OPEN
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_OPEN
#elif CONFIG_ESP_WIFI_AUTH_WEP
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WEP
#elif CONFIG_ESP_WIFI_AUTH_WPA_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WPA_PSK
#elif CONFIG_ESP_WIFI_AUTH_WPA2_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WPA2_PSK
#elif CONFIG_ESP_WIFI_AUTH_WPA_WPA2_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WPA_WPA2_PSK
#elif CONFIG_ESP_WIFI_AUTH_WPA3_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WPA3_PSK
#elif CONFIG_ESP_WIFI_AUTH_WPA2_WPA3_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WPA2_WPA3_PSK
#elif CONFIG_ESP_WIFI_AUTH_WAPI_PSK
#define ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD WIFI_AUTH_WAPI_PSK
#endif

/* FreeRTOS event group to signal when we are connected*/
static EventGroupHandle_t s_wifi_event_group;

/* The event group allows multiple bits for each event, but we only care about two events:
 * - we are connected to the AP with an IP
 * - we failed to connect after the maximum amount of retries */
#define WIFI_CONNECTED_BIT BIT0
#define WIFI_FAIL_BIT      BIT1

static const char *TAG = "wifi station";

static int s_retry_num = 0;


static void event_handler(void* arg, esp_event_base_t event_base,
                                int32_t event_id, void* event_data)
{
    if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (event_base == WIFI_EVENT && event_id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *disc =
            (const wifi_event_sta_disconnected_t *)event_data;
        if (disc) {
            ESP_LOGI(TAG, "disconnected reason=%d rssi=%d",
                     disc->reason, disc->rssi);
        }
        if (s_retry_num < EXAMPLE_ESP_MAXIMUM_RETRY) {
            esp_wifi_connect();
            s_retry_num++;
            ESP_LOGI(TAG, "retry to connect to the AP");
        } else {
            xEventGroupSetBits(s_wifi_event_group, WIFI_FAIL_BIT);
        }
        ESP_LOGI(TAG,"connect to the AP fail");
    } else if (event_base == IP_EVENT && event_id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t* event = (ip_event_got_ip_t*) event_data;
        ESP_LOGI(TAG, "got ip:" IPSTR, IP2STR(&event->ip_info.ip));
        s_retry_num = 0;
        xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);
    }
}

void wifi_init_sta(void)
{
    s_wifi_event_group = xEventGroupCreate();

    ESP_ERROR_CHECK(esp_netif_init());

    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));

    esp_event_handler_instance_t instance_any_id;
    esp_event_handler_instance_t instance_got_ip;
    ESP_ERROR_CHECK(esp_event_handler_instance_register(WIFI_EVENT,
                                                        ESP_EVENT_ANY_ID,
                                                        &event_handler,
                                                        NULL,
                                                        &instance_any_id));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(IP_EVENT,
                                                        IP_EVENT_STA_GOT_IP,
                                                        &event_handler,
                                                        NULL,
                                                        &instance_got_ip));

    wifi_config_t wifi_config = {
        .sta = {
            .ssid = EXAMPLE_ESP_WIFI_SSID,
            .password = EXAMPLE_ESP_WIFI_PASS,
            /* Authmode threshold resets to WPA2 as default if password matches WPA2 standards (password len => 8).
             * If you want to connect the device to deprecated WEP/WPA networks, Please set the threshold value
             * to WIFI_AUTH_WEP/WIFI_AUTH_WPA_PSK and set the password with length and format matching to
             * WIFI_AUTH_WEP/WIFI_AUTH_WPA_PSK standards.
             */
            .threshold.authmode = ESP_WIFI_SCAN_AUTH_MODE_THRESHOLD,
            .sae_pwe_h2e = ESP_WIFI_SAE_MODE,
            .sae_h2e_identifier = EXAMPLE_H2E_IDENTIFIER,
#ifdef CONFIG_ESP_WIFI_WPA3_COMPATIBLE_SUPPORT
            .disable_wpa3_compatible_mode = 0,
#endif
        },
    };
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA) );
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wifi_config) );
    ESP_ERROR_CHECK(esp_wifi_start() );
    /* 关省电（与 c6LOS 端口一致），必须在连接之前设置，
     * 否则 MAC 会在 DTIM 间休眠，寄存器状态不可比。 */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));

    ESP_LOGI(TAG, "wifi_init_sta finished.");

    /* Waiting until either the connection is established (WIFI_CONNECTED_BIT) or connection failed for the maximum
     * number of re-tries (WIFI_FAIL_BIT). The bits are set by event_handler() (see above) */
    EventBits_t bits = xEventGroupWaitBits(s_wifi_event_group,
            WIFI_CONNECTED_BIT | WIFI_FAIL_BIT,
            pdFALSE,
            pdFALSE,
            portMAX_DELAY);

    /* xEventGroupWaitBits() returns the bits before the call returned, hence we can test which event actually
     * happened. */
    if (bits & WIFI_CONNECTED_BIT) {
        ESP_LOGI(TAG, "connected to ap SSID:%s password:%s",
                 EXAMPLE_ESP_WIFI_SSID, EXAMPLE_ESP_WIFI_PASS);
    } else if (bits & WIFI_FAIL_BIT) {
        ESP_LOGI(TAG, "Failed to connect to SSID:%s, password:%s",
                 EXAMPLE_ESP_WIFI_SSID, EXAMPLE_ESP_WIFI_PASS);
    } else {
        ESP_LOGE(TAG, "UNEXPECTED EVENT");
    }
}



/* c6os 目标验证：真板取 https://qq.com 页面数据 */
static char g_body[768];
static int g_body_len = 0;

/* ===================================================================
 * 寄存器全量差分插桩（与 c6LOS 端口对照用）
 *
 * 把 0x60033000..0x60033eff 这 1024 个字采两遍：
 *   A) 已连上但还没开始抓取（空闲、且已关省电）
 *   B) HTTPS 抓取进行中（真有收发活动）
 * 只打印**两次不同**的字，从而直接找出"只在收发活动时变化"的寄存器，
 * 再回 c6LOS 里检查它们 —— 比人工猜寄存器名高效得多。
 * =================================================================== */
#define WBASE 0x60033000u
#define WN    1024
static uint32_t g_widle[WN];
static uint32_t g_wact[WN];
static volatile int g_samp_enable = 0;
static volatile uint32_t g_samp_n = 0;

static void snap_all(uint32_t *dst)
{
    for (int i = 0; i < WN; i++) {
        dst[i] = *(volatile uint32_t *)(WBASE + (uint32_t)i * 4u);
    }
}

/* 记录 0x60033d00（TX 描述符地址寄存器）出现过的所有不同非零值。
 * 目的：看 IDF 真正使用的 TX 描述符地址落在哪个内存区
 * （内部 RAM 0x3f… / 外部 0xc0… / flash 0x40…），
 * 再和 c6LOS 里那个恒定的 0xc06d0dd4 对比。 */
#define DST_N 8
static uint32_t g_dst[DST_N];
static volatile int g_dst_n = 0;

static void samp_task(void *arg)
{
    (void)arg;
    for (;;) {
        if (g_samp_enable != 0) {
            snap_all(g_wact);
            g_samp_n++;
            {
                uint32_t v = *(volatile uint32_t *)0x60033d00u;
                if (v != 0u) {
                    int seen = 0;
                    for (int k = 0; k < g_dst_n; k++) {
                        if (g_dst[k] == v) { seen = 1; break; }
                    }
                    if (!seen && g_dst_n < DST_N) {
                        g_dst[g_dst_n++] = v;
                    }
                }
            }
        }
        vTaskDelay(1);   /* 必须真正让出 CPU，忙等会饿死 IDLE0 触发看门狗 */
    }
}

static void samp_dump(void)
{
    int n = 0;
    ESP_LOGI("samp", "WDIFF begin samples=%u", (unsigned)g_samp_n);
    for (int i = 0; i < WN; i++) {
        if (g_widle[i] != g_wact[i]) {
            ESP_LOGI("samp", "WDIFF %08x idle=%08x act=%08x",
                     (unsigned)(WBASE + (uint32_t)i * 4u),
                     (unsigned)g_widle[i], (unsigned)g_wact[i]);
            n++;
        }
    }
    ESP_LOGI("samp", "WDIFF end n=%d", n);
    for (int k = 0; k < g_dst_n; k++) {
        ESP_LOGI("samp", "DST %08x", (unsigned)g_dst[k]);
    }
    ESP_LOGI("samp", "DST n=%d", g_dst_n);
}

static esp_err_t http_event_handler(esp_http_client_event_t *evt)
{
    if (evt->event_id == HTTP_EVENT_ON_DATA && g_body_len < 600) {
        int k = evt->data_len;
        if (k > 600 - g_body_len) k = 600 - g_body_len;
        memcpy(g_body + g_body_len, evt->data, k);
        g_body_len += k;
        g_body[g_body_len] = 0;
    }
    return ESP_OK;
}
static void https_qq_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(200));
    snap_all(g_widle);          /* A) 空闲常开态 */
    ESP_LOGI("samp", "idle snap ok");
    g_samp_enable = 1;          /* 之后由采样任务持续刷新 B) 活动态 */
    esp_http_client_config_t cfg = {
        .url = "https://qq.com/",
        .method = HTTP_METHOD_GET,
        .timeout_ms = 15000,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .event_handler = http_event_handler,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) { ESP_LOGE("https", "client init failed"); vTaskDelete(NULL); return; }
    g_body_len = 0; g_body[0] = 0;
    esp_err_t e = esp_http_client_perform(c);
    if (e == ESP_OK)
        ESP_LOGI("https", "HTTP status=%d content_length=%d BODY(%d): %.600s",
                 esp_http_client_get_status_code(c),
                 (int)esp_http_client_get_content_length(c), g_body_len, g_body);
    else ESP_LOGE("https", "perform failed: %s", esp_err_to_name(e));
    esp_http_client_cleanup(c);
    samp_dump();
    vTaskDelete(NULL);
}

void app_main(void)
{
    //Initialize NVS
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
      ESP_ERROR_CHECK(nvs_flash_erase());
      ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    if (CONFIG_LOG_MAXIMUM_LEVEL > CONFIG_LOG_DEFAULT_LEVEL) {
        /* If you only want to open more logs in the wifi module, you need to make the max level greater than the default level,
         * and call esp_log_level_set() before esp_wifi_init() to improve the log level of the wifi module. */
        esp_log_level_set("wifi", CONFIG_LOG_MAXIMUM_LEVEL);
    }

    ESP_LOGI(TAG, "ESP_WIFI_MODE_STA");
    wifi_init_sta();
    /* 关掉省电（与 c6LOS 端口一致），否则 MAC 会在 DTIM 间休眠，
     * 采到的寄存器状态与我们的"常开"状态不可比。 */
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    xTaskCreate(samp_task, "samp", 3072, NULL, 1, NULL);
    xTaskCreate(https_qq_task, "https_qq", 8192, NULL, 5, NULL);
}
