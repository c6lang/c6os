/* 环境诊断工具：扫一遍所有 AP 并打印 SSID/BSSID/信道/RSSI。
 * 用途：判定"板子看不到 AP"到底是端口问题还是环境问题。 */
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "nvs_flash.h"

void app_main(void)
{
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    esp_netif_init();
    esp_event_loop_create_default();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    vTaskDelay(pdMS_TO_TICKS(2000));
    for (int round = 0; round < 6; round++) {
        wifi_scan_config_t sc;
        memset(&sc, 0, sizeof(sc));
        sc.show_hidden = true;
        esp_err_t r = esp_wifi_scan_start(&sc, true);
        uint16_t num = 0;
        esp_wifi_scan_get_ap_num(&num);
        printf("[scan] round=%d rc=%d apnum=%u\n", round, (int)r, (unsigned)num);
        wifi_ap_record_t recs[40];
        uint16_t cnt = 40;
        if (esp_wifi_scan_get_ap_records(&cnt, recs) == ESP_OK) {
            for (int i = 0; i < cnt; i++) {
                printf("[ap] %d ssid=\"%s\" bssid=%02x:%02x:%02x:%02x:%02x:%02x ch=%u rssi=%d auth=%u\n",
                       i, (const char *)recs[i].ssid,
                       recs[i].bssid[0], recs[i].bssid[1], recs[i].bssid[2],
                       recs[i].bssid[3], recs[i].bssid[4], recs[i].bssid[5],
                       (unsigned)recs[i].primary, (int)recs[i].rssi,
                       (unsigned)recs[i].authmode);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(3000));
    }
    printf("[scan] done\n");
}
