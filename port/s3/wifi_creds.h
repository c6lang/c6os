/* WiFi 账号（STA）+ 目标 AP 身份 —— 板子要联网就必须填这里，或者用 make 变量传：
 *
 *     make C6_ROOT=/home/winger/c6 https S3_WIFI_SSID='"MyAP"' S3_WIFI_PASS='"secret"'
 *
 * 注意 make 变量里的引号要写成 '"..."'（双引号是 C 字符串的一部分）。
 * 留空则会跳过关联，串口打印 "[wifi] 没给 SSID，跳过关联"。
 *
 * §4507 目标 AP 的**身份**（SSID / 口令 / BSSID / 主信道）从这里统一取：
 * 之前这些值在 `wifi_glue.c` / `wpa_supp.c` 里各写一份（旧 AP
 * `weforpay.com` / `dc:d8:7c:5a:7a:46`），一旦换 AP 就得改十几处、还容易
 * 漏掉某处比对 ⇒ "BSS/RC 桥"里的记录与 profile 各说各话。
 * IDF 参考工程（tools/idf_https_reference）已实测目标 AP：
 *   SSID=iotalking.top  BSSID=d2:1b:42:3a:85:f2  ch=6  WPA2-PSK。
 * 全部宏都在 `.flash.rodata`（字符串常量），**不新增 `.bss`**。
 */
/* 本地账号文件（不进版本库，见 .gitignore）：port/s3/wifi_creds_local.h
 * 里面写
 *     #define S3_WIFI_SSID "MyAP"
 *     #define S3_WIFI_PASS "secret"
 *     #define S3_WIFI_BSSID0 0x..  ... S3_WIFI_BSSID5
 *     #define S3_WIFI_CHAN 6
 * 这样既不用在命令行上跟引号搏斗，也不会把口令提交进仓库。 */
#if defined(__has_include)
#if __has_include("wifi_creds_local.h")
#include "wifi_creds_local.h"
#endif
#endif

#ifndef S3_WIFI_SSID
#define S3_WIFI_SSID "iotalking.top"
#endif
#ifndef S3_WIFI_PASS
#define S3_WIFI_PASS "weforpay"
#endif

/* BSSID 按 6 个独立字节配置，方便在本地头里只改一个字节。 */
#ifndef S3_WIFI_BSSID0
#define S3_WIFI_BSSID0 0xd2u
#endif
#ifndef S3_WIFI_BSSID1
#define S3_WIFI_BSSID1 0x1bu
#endif
#ifndef S3_WIFI_BSSID2
#define S3_WIFI_BSSID2 0x42u
#endif
#ifndef S3_WIFI_BSSID3
#define S3_WIFI_BSSID3 0x3au
#endif
#ifndef S3_WIFI_BSSID4
#define S3_WIFI_BSSID4 0x85u
#endif
#ifndef S3_WIFI_BSSID5
#define S3_WIFI_BSSID5 0xf2u
#endif
/* 目标 AP 的主信道（IDF 实测 ch6）。 */
#ifndef S3_WIFI_CHAN
#define S3_WIFI_CHAN 6u
#endif

/* 数组初始化用的 6 字节列表。 */
#define S3_WIFI_BSSID_LIST \
    S3_WIFI_BSSID0, S3_WIFI_BSSID1, S3_WIFI_BSSID2, \
    S3_WIFI_BSSID3, S3_WIFI_BSSID4, S3_WIFI_BSSID5

/* SSID 长度（C 字符串字面量，不含结尾 NUL）。 */
#define S3_WIFI_SSID_LEN ((u32)(sizeof(S3_WIFI_SSID) - 1u))

/* SSID 前 4 字节 / 后 2 字节（小端 32/16 位），用于"不新增字符串"的比对。 */
#define S3_WIFI_SSID_W0 \
    ((S3_WIFI_SSID)[0] | ((u32)(S3_WIFI_SSID)[1] << 8) \
     | ((u32)(S3_WIFI_SSID)[2] << 16) | ((u32)(S3_WIFI_SSID)[3] << 24))
/* BSSID 前 4 字节 / 后 2 字节（小端），用于 AUTH 帧头比对。 */
#define S3_WIFI_BSSID_W0 \
    ((u32)S3_WIFI_BSSID0 | ((u32)S3_WIFI_BSSID1 << 8) \
     | ((u32)S3_WIFI_BSSID2 << 16) | ((u32)S3_WIFI_BSSID3 << 24))
#define S3_WIFI_BSSID_W4 \
    ((u32)S3_WIFI_BSSID4 | ((u32)S3_WIFI_BSSID5 << 8))
