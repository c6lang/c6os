/* wpa_supp：c6LOS 自己的 WPA2-PSK supplicant（4 步握手）
 *
 * 为什么要有这个文件
 * ==================
 * 板子现在能扫到 AP、能发 AUTH/ASSOC，但 assoc response 之后 AP 立刻发
 * EAPOL-Key(Msg1)，而固件里**没有 supplicant**：
 *   · `esp_wifi_register_wpa2_cb_internal()` 从未调用 ⇒ `g_ic+0x1b8 == 0`
 *     ⇒ 库的 `sta_rx_eapol`(0x403837cc) 直接把 EAPOL 丢掉；
 *   · 即使注册了，库也只对 `g_ic+0x1FD`（认证模式）∈ {4,8,12} 走
 *     `wpa2_sm_rx_eapol` 那条路（静态位表 0xffffdbef）。而端口为了让
 *     assoc request 带上 RSN IE，必须让 `g_ic+0x1FD = 3`（WPA2_PSK）——
 *     `esp_wifi_sta_prof_is_wpa_internal`(0x4203f7ec) 只对 {2,3,6} 返回 1。
 *     ⇒ 库那条路在本工程里**注定走不到**，所以这里自己做两件事：
 *       1) 仍然注册 `struct wpa2_funcs`（`g_ic+0x1b8 != 0`，M1 判据）；
 *       2) 由 `wifi_glue.c` 的 RX 钩子（`s3_rx_hdr_fix` 里 LLC=88 8e 的
 *          分支）把 EAPOL 直接喂给本文件的 `c6_wpa_sm_rx_eapol()`。
 *
 * 实现范围（由浅入深，每一步都能单独验证）
 * ========================================
 *   M1  Msg1 解析：打印 `[w2]m1 ki=… rp=… an=…`（KeyInfo / replay / ANonce）
 *   M2  派生 PTK（PBKDF2-SHA1 PSK + SHA1-PRF-512），组 Msg2（RSN IE 用
 *       `g_ic+52` 里库自己那份，保证和 assoc request 逐字节一致），
 *       HMAC-SHA1 MIC，`esp_wifi_internal_tx(0, eth, 14+len)` 发出
 *   M3  校验 AP 的 Msg3：ANonce 一致 + MIC，AES-unwrap KeyData，
 *       解出 GTK KDE，装 PTK/GTK（`esp_wifi_set_sta_key_internal`）
 *   M4  回 Msg4（SECURE 位保留），然后 `esp_wifi_auth_done_internal()`
 *       —— 这一步才会让库把 connect status 推到 1。
 *
 * ABI / 放置
 * ==========
 *   · 本文件按 `-mabi=$(S3_SHIM_ABI)`（windowed）编译：它从闭源库的
 *     回调路径被 `callx8` 调用，自己也要调 `esp_wifi_internal_tx()` 等
 *     windowed 库函数。
 *   · 代码全部 `.flash.text`（IRAM 零余量），常量全部 `.flash.rodata`
 *     （默认 `.rodata` 会落进 DRAM 的 `.data`）。
 *   · **状态放 `.extheap`**：DRAM 的 `.bss` 只剩 ~144 字节余量
 *     （link.ld 的 `S3 main stack < 6KB` 断言会直接挡下来），而
 *     `.extheap`（0x3fcdd800 起 20000 字节）之后还有 512 字节余量
 *     （`_extheap_end <= 0x3FCE2820` 是 ROM 数据区边界）。
 */

#include <string.h>

#include "wifi_creds.h"

typedef unsigned char u8;
typedef unsigned int u32;

/* ---- 常量（都在 .flash.rodata）--------------------------------------- */
#define EAPOL_HDR_LEN   4u
#define EAPOL_KEY_FIXED 95u          /* EAPOL-Key 描述符固定部分 */
#define NONCE_LEN       32u
#define KCK_LEN         16u
#define KEK_LEN         16u
#define TK_LEN          16u

/* KeyInfo 位（IEEE 802.11i 8.5.2） */
#define KI_TYPE    0x0008u           /* pairwise（=1） */
#define KI_ACK     0x0080u
#define KI_MIC     0x0100u
#define KI_SECURE  0x0200u
#define KI_ERROR   0x0400u
#define KI_REQ     0x0800u
#define KI_ENC     0x1000u
#define KI_VER_HMAC_SHA1_AES 2u      /* WPA2-PSK/CCMP 的 MIC 算法 */

/* enum wpa_alg / enum key_flag（与 IDF esp_wifi_driver.h 对齐） */
#define ALG_CCMP   3
#define KF_MODIFY   0x01u
#define KF_RX       0x04u
#define KF_TX       0x08u
#define KF_GROUP    0x10u
#define KF_PAIRWISE 0x20u

/* AP / STA 的 MAC。端口里这两个地址本来就是写死的（同一块板、同一个 AP）。 */
__attribute__((section(".flash.rodata")))
static const u8 g_ap_mac[6] = { S3_WIFI_BSSID_LIST };
__attribute__((section(".flash.rodata")))
static const u8 g_sta_mac[6] = { 0xcc, 0x8d, 0xa2, 0xec, 0x99, 0xc4 };

/* WPA2-PSK 的 passphrase（= 目标 AP weforpay.com 的口令）。
 * 说明：`g_wifi_nvs` 里的 profile 也有 password 字段，但它的偏移/长度在
 * 反汇编里没有百分百确认（+40 / +47 两种说法），而 PBKDF2 只要错一个字节
 * 就整条 PTK 全错。这里先用已知值，并在 `[w2]pmk` 行把 SSID 打出来对照。 */
__attribute__((section(".flash.rodata")))
static const char g_ssid[] = S3_WIFI_SSID;
__attribute__((section(".flash.rodata")))
static const char g_pass[] = S3_WIFI_PASS;

/* AP 的 RSN IE（WPA2-PSK / CCMP），`g_ic+52` 不可用时的回退值 */
__attribute__((section(".flash.rodata")))
static const u8 g_rsn_def[22] = {
    0x30u, 0x14u, 0x01u, 0x00u,
    0x00u, 0x0fu, 0xacu, 0x04u,        /* group    : CCMP */
    0x01u, 0x00u,
    0x00u, 0x0fu, 0xacu, 0x04u,        /* pairwise : CCMP */
    0x01u, 0x00u,
    0x00u, 0x0fu, 0xacu, 0x02u,        /* AKM      : PSK  */
    0x00u, 0x00u
};

/* §3812 `ieee80211_raw_frame_sanity_check` 的只读桩节点：
 * 它只看 `*(vif+228)+4` 与帧 addr1 是否相同（见 0x42031b0e 反汇编）。
 * AP 没回 auth response 时库的 `iv_bss` 仍是 0，这一层会返回 0x3004
 * 把帧挡在门外；自检时临时塞这个桩，让判据回到"MAC 能不能发"本身。 */
__attribute__((section(".flash.rodata")))
static const u8 g_bss_stub[64] = {
    0u, 0u, 0u, 0u,
    S3_WIFI_BSSID_LIST,
    0u, 0u, 0u, 0u
};

__attribute__((section(".flash.rodata")))
static const char g_prf_label[] = "Pairwise key expansion";


/* 格式串全部显式放 .flash.rodata：默认的 `.rodata` 会落进 DRAM 的
 * `.data`，而 link.ld 的 `S3 main stack < 6KB` 断言只剩 ~144 字节余量。 */
__attribute__((section(".flash.rodata")))
static const char f_w2_00[] = "[w2]rsn def\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_01[] = "[w2]rsn ic len=%u\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_02[] = "[w2]pmk ssid=%s r=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_03[] = "[w2]prf fail\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_04[] = "[w2]m2 mic fail\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_05[] = "[w2]m2 len=%u ie=%u rc=%d itx=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_06[] = "[w2]m1 ki=%x rp=%x%x an=%x%x st=%u\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_07[] = "[w2]ptk kck0=%x tk0=%x\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_08[] = "[w2]m3 ver=%u skip\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_09[] = "[w2]m3 anonce mismatch\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_10[] = "[w2]m3 mic bad %x%x\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_11[] = "[w2]m3 mic ok ki=%x kd=%u\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_12[] = "[w2]m3 kd len=%u\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_13[] = "[w2]unwrap fail\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_14[] = "[w2]gtk idx=%u tx=%u len=%u\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_15[] = "[w2]m4 len=%u rc=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_16[] = "[w2]ptk rx rc=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_17[] = "[w2]ptk tx rc=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_18[] = "[w2]gtk rc=%d\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_19[] = "[w2]done rc=%d\n";
#if 1 /* §3812 自检常开（空口无 AP 时也能验证 M2 的 TX 链路） */
__attribute__((section(".flash.rodata")))
static const char f_w2_21[] = "[w2]st synthetic msg1\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_22[] = "[w2]st done st=%u flush\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_26[] = "[w2]st flushed\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_27[] = "[w2]raw p228=%x stub=%u\n";
#endif
__attribute__((section(".flash.rodata")))
static const char f_w2_20[] = "[w2]reg rc=%d t=%x b18=%x\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_23[] = "[w2]m2 tx fail\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_24[] = "[w2]m4 tx fail\n";
/* §3701 裸 TX 判据行：fc/长度/seq/返回码一次看全（抓包对照用）。 */
__attribute__((section(".flash.rodata")))
static const char f_w2_25[] = "[w2]rawtx fc=%04x len=%u sq=%u rc=%d\n";
/* §3720 **真板↔宿主逐字节比对用的十六进制转储。**
 * 每行 16 字节，行首是"标签 + 字节偏移"，宿主脚本照抄这 6 组值即可独立复算
 *   tag 'I' = Msg1 整条 EAPOL      'M' = Msg2 整帧（802.11 头+LLC+EAPOL）
 *       'P' = PMK 32B              'K' = PTK 48B（KCK16|KEK16|TK16）
 *       'N' = ANonce 32B           'S' = SNonce 32B */
__attribute__((section(".flash.rodata")))
static const char f_w2_hx[] =
    "[w2]%c%02x: %02x %02x %02x %02x %02x %02x %02x %02x "
    "%02x %02x %02x %02x %02x %02x %02x %02x\n";
/* §3720 AP 重传 Msg1（同 replay）时的短行：n = 累计 Msg1 数 */
__attribute__((section(".flash.rodata")))
static const char f_w2_m1x[] = "[w2]m1x n=%u rp=%x\n";
/* §3720 Msg1 的 EAPOL 总长 + Key Data Length（判据：kd>0 才可能有 PMKID） */
__attribute__((section(".flash.rodata")))
static const char f_w2_23b[] = "[w2]m1e len=%u kd=%u\n";

/* ---- 状态（.extheap，见文件头）-------------------------------------- */
struct supp_state {
    u8  pmk[32];
    u8  snonce[NONCE_LEN];
    u8  anonce[NONCE_LEN];
    u8  kck[KCK_LEN];
    u8  kek[KEK_LEN];
    u8  tk[TK_LEN];
    u8  gtk[16];
    u8  ap[6];                      /* Msg1 的源地址（= AP BSSID） */
    u8  replay[8];
    u8  rp3[8];                     /* Msg3 的 replay（去重，避免重复回 Msg4） */
    u8  rsn_ie[24];
    u8  st;                         /* 0=idle 1=Msg1 2=Msg2 已发 3=Msg3 验过 4=Msg4 已发 */
    u8  pmk_ok;
    u8  rsn_len;
    u8  ver;
    u32 rng;
    u32 n1;
    u32 n2;
    u32 n3;
    u32 n4;
    u32 tx_rc;
    u8  txseq;                      /* §3701 裸 TX 的 802.11 序列号（自增） */
    u8  frm[160];                   /* eth(14) / 802.11(24+8) + EAPOL(<=121) */
};

__attribute__((section(".extheap"), aligned(16)))
static struct supp_state g_s;

/* ---- 外部依赖（都是 windowed）--------------------------------------- */
extern int s3_ets_printf(const char *fmt, ...);
extern int c6_pbkdf2_sha1(const char *passphrase, const char *ssid,
                          unsigned int ssid_len, int iterations,
                          unsigned char *buf, unsigned int buflen);
extern int c6_sha1_prf(const unsigned char *key, unsigned int key_len,
                       const char *label, const unsigned char *data,
                       unsigned int data_len, unsigned char *buf,
                       unsigned int buf_len);
extern int c6_wpa_eapol_key_mic(const unsigned char *kck, unsigned int kck_len,
                                int ver, const unsigned char *buf,
                                unsigned int len, unsigned char *mic);
extern int c6_aes_unwrap(const unsigned char *kek, unsigned int kek_len,
                         int n, const unsigned char *cipher,
                         unsigned char *plain);
extern int esp_wifi_internal_tx(int iface, void *buffer, unsigned short len);
/* §3701 端口裸 TX：`esp_wifi_80211_tx`(0x42031890) 是库自己的原始帧注入
 * 入口，**没有"必须已关联"的状态检查**（反汇编：只过
 * `ieee80211_raw_frame_sanity_check` → `ic_ebuf_alloc(buf,1,len)` →
 * 填 PLCP 长/速率 → `ieee80211_post_hmac_tx`）。这正好绕开
 * `esp_wifi_internal_tx` 在未关联态返回的 0x3006(ESP_ERR_WIFI_STATE)。 */
extern int esp_wifi_80211_tx(int iface, void *buf, unsigned short len,
                             unsigned char en_sys_seq);
extern int esp_wifi_set_sta_key_internal(int alg, u8 *addr, int key_idx,
                                         int set_tx, u8 *seq, unsigned int seq_len,
                                         u8 *key, unsigned int key_len,
                                         int key_flag);
extern int esp_wifi_register_wpa2_cb_internal(void *cb);
extern int esp_wifi_auth_done_internal(void);
extern unsigned char g_ic[];

/* ---- 小工具 --------------------------------------------------------- */
__attribute__((section(".flash.text"), always_inline))
static inline u32 rbe16(const u8 *p)
{
    return ((u32)p[0] << 8) | (u32)p[1];
}

__attribute__((section(".flash.text"), always_inline))
static inline void wbe16(u8 *p, u32 v)
{
    p[0] = (u8)((v >> 8) & 0xFFu);
    p[1] = (u8)(v & 0xFFu);
}

__attribute__((section(".flash.text"), always_inline))
static inline int in_ram(u32 p)
{
    return (p >= 0x3f000000u && p < 0x40000000u);
}

__attribute__((section(".flash.text"), noinline))
static u32 supp_rand(void)
{
    u32 x = g_s.rng;

    if (x == 0u) { x = 0x9e3779b9u; }
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    g_s.rng = x;
    return x;
}

/* §3720 十六进制转储（每行 16 字节）。`n` 会向上取整到 16 的倍数：
 * 调用点已经保证源缓冲在后面还有余量（Msg1 在 1600B 的 RX 缓冲里，
 * Msg2 在 g_s.frm[160] 里且帧长 153 ⇒ 读到 160 不越界）。 */
__attribute__((section(".flash.text"), noinline))
static void w2_dump(u32 tag, const u8 *p, u32 n)
{
    u32 o;

    for (o = 0u; o < n; o = o + 16u) {
        s3_ets_printf(f_w2_hx, tag, o,
                      (u32)p[o],      (u32)p[o + 1u],  (u32)p[o + 2u],
                      (u32)p[o + 3u], (u32)p[o + 4u],  (u32)p[o + 5u],
                      (u32)p[o + 6u], (u32)p[o + 7u],  (u32)p[o + 8u],
                      (u32)p[o + 9u], (u32)p[o + 10u], (u32)p[o + 11u],
                      (u32)p[o + 12u],(u32)p[o + 13u], (u32)p[o + 14u],
                      (u32)p[o + 15u]);
    }
}

/* RSN IE：优先用库自己给 assoc request 用的那一份（`g_ic+52`，布局
 * `{u16 总长; u8 ie[]}`，反汇编 0x4202f4d4: a7=*(ic+52); n=*(u8*)(a7+3)+2），
 * 这样 Msg2 里的 IE 与 assoc request 逐字节一致（不少 AP 会比对）。 */
__attribute__((section(".flash.text"), noinline))
static void supp_load_rsn_ie(void)
{
    u32 p = *(volatile u32 *)(void *)(g_ic + 52u);

    g_s.rsn_len = 0u;
    if (in_ram(p) != 0) {
        u32 l = (u32)*(volatile u8 *)(void *)(p + 3u);    /* IE 的 length 字节 */

        if (l >= 2u && l <= 20u) {
            memcpy(g_s.rsn_ie, (const void *)(void *)(p + 2u), l + 2u);
            g_s.rsn_len = (u8)(l + 2u);
        }
    }
    if (g_s.rsn_len == 0u) {
        memcpy(g_s.rsn_ie, g_rsn_def, 22u);
        g_s.rsn_len = 22u;
        s3_ets_printf(f_w2_00);
    } else {
        s3_ets_printf(f_w2_01, (u32)g_s.rsn_len);
    }
}

/* PMK = PBKDF2(HMAC-SHA1, passphrase, ssid, 4096, 32)。
 * 只在第一次用到时算（4096 轮 SHA1，几十毫秒）。 */
__attribute__((section(".flash.text"), noinline))
static void supp_make_pmk(void)
{
    int r;

    if (g_s.pmk_ok != 0u) { return; }
    r = c6_pbkdf2_sha1(g_pass, g_ssid, (u32)(sizeof g_ssid - 1u), 4096, g_s.pmk, 32u);
    s3_ets_printf(f_w2_02, g_ssid, r);
    if (r == 0) {
        g_s.pmk_ok = 1u;
    }
}

/* PTK = PRF-512(PMK, "Pairwise key expansion",
 *               min(AA,SPA)||max(AA,SPA)||min(ANonce,SNonce)||max(ANonce,SNonce))
 * CCMP 下取前 48 字节：KCK16 | KEK16 | TK16 */
__attribute__((section(".flash.text"), noinline))
static void supp_make_ptk(void)
{
    u8 data[76];
    u8 ptk[48];
    u32 o = 0u;
    const u8 *aa = g_s.ap;
    const u8 *spa = g_sta_mac;

    if (memcmp(aa, spa, 6) < 0) {
        memcpy(data + o, aa, 6); o += 6u;
        memcpy(data + o, spa, 6); o += 6u;
    } else {
        memcpy(data + o, spa, 6); o += 6u;
        memcpy(data + o, aa, 6); o += 6u;
    }
    if (memcmp(g_s.anonce, g_s.snonce, NONCE_LEN) < 0) {
        memcpy(data + o, g_s.anonce, NONCE_LEN); o += NONCE_LEN;
        memcpy(data + o, g_s.snonce, NONCE_LEN); o += NONCE_LEN;
    } else {
        memcpy(data + o, g_s.snonce, NONCE_LEN); o += NONCE_LEN;
        memcpy(data + o, g_s.anonce, NONCE_LEN); o += NONCE_LEN;
    }
    if (c6_sha1_prf(g_s.pmk, 32u, g_prf_label, data, 76u, ptk, 48u) != 0) {
        s3_ets_printf(f_w2_03);
        return;
    }
    memcpy(g_s.kck, ptk, KCK_LEN);
    memcpy(g_s.kek, ptk + KCK_LEN, KEK_LEN);
    memcpy(g_s.tk, ptk + KCK_LEN + KEK_LEN, TK_LEN);
}

/* ---- §3701 端口裸 TX：把 EAPOL 封成 802.11 data 帧直接注入 ------------
 *
 * 为什么需要：`esp_wifi_internal_tx()`(0x40383ebc) 走
 * `ieee80211_output_do(iface, buf, len, 0, 0)`，而库认为本机**没有关联**
 * （端口绕开了库的 cnx 状态机）⇒ 真板稳定返回 **0x3006
 * (ESP_ERR_WIFI_STATE)**，Msg2 一帧都没上空中。
 *
 * 改用 `esp_wifi_80211_tx()`(0x42031890) —— 库自己的原始帧注入入口。
 * 反汇编确认它**没有关联态检查**，只做：
 *   `ieee80211_raw_frame_sanity_check` → `ic_ebuf_alloc(buf,1,len)` →
 *   写 `*(u16*)(eb+20)=24` / `*(u16*)(eb+22)=len-24` → 按 iface 取速率
 *   (`ic_get_80211_tx_rate`) → `ieee80211_post_hmac_tx(eb)`。
 * 也就是和 AUTH 完全同源的 `ic_tx_pkt` 通路（抓包里 `[atx] r=0 tx=4 h=0`
 * 与 `[t1]/[t2]` 证明这条通路能把帧打上空中）。
 *
 * sanity check 对我们的 data 帧要求（逐条从 0x42031719..0x42031866 读出）：
 *   · 24 <= len <= 1500；
 *   · byte1 & 0x3C == 0        （无 Retry/MoreData/Protected 等位）；
 *   · (byte0 & 0x0C) == 8      （type = data）；
 *   · (byte1 & 0x03) == 1      （ToDS=1、FromDS=0，STA 发往 AP）；
 *   · addr2 == 本机 MAC；
 *   · `*(vif+228)` 非空且 `node+4 == addr1`（addr1 必须是当前 BSSID）；
 *   · 第 4 个实参 `en_sys_seq` 非 0。
 *
 * 帧布局（在 `g_s.frm` 里原地重排，不新增 DRAM —— .extheap 已到上限）：
 *   +0  FC = 0x0108（data / ToDS=1；Protected=0 ⇒ 明文，符合四步握手）
 *   +2  duration = 0
 *   +4  addr1 = BSSID      +10 addr2 = STA MAC      +16 addr3 = BSSID
 *   +22 seq（自增 << 4）
 *   +24 LLC/SNAP `aa aa 03 00 00 00 88 8e`
 *   +32 EAPOL（Msg2 约 121 字节 ⇒ 整帧约 153 字节）
 * --------------------------------------------------------------------- */
__attribute__((section(".flash.text"), noinline))
static int supp_raw_tx(u32 elen)
{
    extern int s3_wifi_tx_cache_drain(void);
    u8 *f = g_s.frm;
    u32 i;
    u32 vif = 0u;          /* §3812 STA 口 vif（g_ic+16） */
    u32 stubbed = 0u;      /* §3812 是否临时塞了 BSS 桩节点 */
    int rc;

    if (elen == 0u || (32u + elen) > (u32)sizeof g_s.frm) { return -1; }
    /* EAPOL 从 +14 搬到 +32：dst > src，倒序拷贝即可（不依赖 memmove） */
    for (i = elen; i > 0u; i--) { f[32u + i - 1u] = f[14u + i - 1u]; }
    f[0] = 0x08u; f[1] = 0x01u;      /* data, ToDS=1 */
    f[2] = 0x00u; f[3] = 0x00u;
    memcpy(f + 4u,  g_s.ap, 6);      /* addr1 = BSSID */
    memcpy(f + 10u, g_sta_mac, 6);   /* addr2 = STA   */
    memcpy(f + 16u, g_s.ap, 6);      /* addr3 = BSSID */
    g_s.txseq = (u8)(g_s.txseq + 1u);
    f[22] = (u8)((u32)g_s.txseq << 4);
    f[23] = 0x00u;
    f[24] = 0xAAu; f[25] = 0xAAu; f[26] = 0x03u; f[27] = 0x00u;
    f[28] = 0x00u; f[29] = 0x00u; f[30] = 0x88u; f[31] = 0x8Eu;
    /* §3701 ★ **先把 EB 配额还回来，再注入。**
     *
     * `esp_wifi_80211_tx` 内部走 `ic_ebuf_alloc(buf, 1, len)`（type 1），
     * 而各类型的 `used` 只增不减 ⇒ 真板 round-2 返回 **0x101
     * (ESP_ERR_NO_MEM)**。`s3_eb_unstick` 是端口既有的"只清记账、
     * 不动空闲链"回收器（原本只补 type 2/3，现已覆盖 0..4）。
     * 它必须紧贴在注入之前调用：中间的库调用可能把上限改回去。 */
    { extern void s3_eb_unstick(int do_print); s3_eb_unstick(0); }
    /* §3812 **稳态前置诊断 + 必要时补桩节点。**
     * `ieee80211_raw_frame_sanity_check`（0x42031a10）在 STA 口要求
     *   `*(vif+228) != 0 && memcmp(*(vif+228)+4, addr1, 6) == 0`
     * （0x42031b0e/1b16 两条 memcmp）。AP 缺席时库的 `iv_bss` 可能还是 0
     * ⇒ 返回 0x3004，帧根本没机会进 MAC。这里把现场值打出来；为 0 时
     * 临时塞只读桩（+4 = 目标 BSSID），在抽完 cacheq 之后还原。 */
    {
        extern unsigned char g_ic[];
        u32 p228 = 0u;
        vif = *(volatile u32 *)(void *)(g_ic + 16u);
        if (vif < 0x3f000000u || vif >= 0x40000000u) { vif = 0u; }
        if (vif != 0u) {
            p228 = *(volatile u32 *)(void *)(vif + 228u);
#ifdef S3_TX_BSS_STUB
            /* §3910 ★ **默认关闭（本轮任务①）。**
             * 这里写的是库的 `iv_bss` 指针（`vif+228`），抽完 cacheq 再改回 0。
             * 即使只在 raw TX 瞬间生效，它也会让库在那一瞬间看到"已有一个
             * BSS"，任何在该窗口里跑的库代码（RX 回调、状态机、EB 回收）
             * 都可能改走不同分支 —— 属于"改库结构"的典型回归源。
             * 默认改为**不写库内存**：p228==0 时照常打日志并直接尝试
             * raw TX（库的 sanity check 若拒绝，就让它拒绝）。
             * 需要复现 [w2]rawtx 取证时用 `-DS3_TX_BSS_STUB` 打开。 */
            if (p228 == 0u) {
                *(volatile u32 *)(void *)(vif + 228u) = (u32)(void *)g_bss_stub;
                stubbed = 1u;
                p228 = (u32)(void *)g_bss_stub;
            }
#endif
        }
        s3_ets_printf(f_w2_27, p228, stubbed);
        rc = esp_wifi_80211_tx(0, f, (unsigned short)(32u + elen), 1u);
    }
    s3_ets_printf(f_w2_25,
                  (u32)f[0] | ((u32)f[1] << 8),
                  32u + elen, (u32)g_s.txseq, rc);
    /* §3800 ★★★★★ **rc=0 只代表 eb 进了库的 `s_tx_cacheq`。**
     *
     * 反汇编 `ieee80211_post_hmac_tx`(0x40382d4c)：它把 eb 链进
     * `s_tx_cacheq`(0x3fcd8288) 后调 `pp_post(5, 0)` —— 这条消息的
     * 处理器是 `ieee80211_output_process`(0x403820b4)，**只有 ppTask 会消费**，
     * 而本端口 ppTask 不跑、且 `__wrap_pp_post` 把 `data==0` 的消息丢弃
     * ⇒ 帧永远停在 cacheq 里（真板：`[w2]rawtx rc=0` 但无 `[t1]`，
     * `[td] qput=14 qget=1`）。
     *
     * 注意**不能**在 `__wrap_pp_post` 里同步跑处理器：`esp_wifi_80211_tx`
     * 是先拿 `g_wifi_global_lock`、调完 post_hmac_tx **之后**才解锁
     * （0x42031c89 post → 0x42031c91..9b unlock），在锁内再进
     * `ieee80211_output_process` 会自锁。这里在库函数返回（锁已释放）后
     * 由端口自己把 cacheq 抽干，并立即把 eb 交给 MAC。
     * 返回 >0 表示抽了几条；失败不影响 rc（帧已入队）。 */
    if (rc == 0) { (void)s3_wifi_tx_cache_drain(); }
    /* §3812 库已处理完这条 eb（或被拒）：还原 iv_bss，不留假节点。
     * §3910 默认关闭：只有打开 S3_TX_BSS_STUB 才需要还原。 */
#ifdef S3_TX_BSS_STUB
    if (stubbed != 0u && vif != 0u) {
        *(volatile u32 *)(void *)(vif + 228u) = 0u;
    }
#endif
    return rc;
}

/* ---- Msg2（STA → AP）------------------------------------------------ */
__attribute__((section(".flash.text"), noinline))
static void supp_send_msg2(void)
{
    u8 *f = g_s.frm;
    u8 *e = f + 14;
    u8 *k = e + EAPOL_HDR_LEN;
    u32 ie = (u32)g_s.rsn_len;
    u32 elen = EAPOL_HDR_LEN + EAPOL_KEY_FIXED + ie;
    u32 flen = 14u + elen;
    static u32 s_dumped;                 /* .bss：每次启动清零 */
    int rc;
    int itx = 0;
    int raw = 0;

    memcpy(f, g_s.ap, 6);
    memcpy(f + 6, g_sta_mac, 6);
    f[12] = 0x88u;
    f[13] = 0x8Eu;

    e[0] = 1u;                                  /* EAPOL version（IDF 也用 1） */
    e[1] = 3u;                                  /* EAPOL-Key */
    wbe16(e + 2, EAPOL_KEY_FIXED + ie);

    memset(k, 0, EAPOL_KEY_FIXED);
    k[0] = 2u;                                  /* RSN key descriptor */
    wbe16(k + 1, KI_VER_HMAC_SHA1_AES | KI_TYPE | KI_MIC);
    wbe16(k + 3, 0u);                           /* key length = 0 */
    memcpy(k + 5, g_s.replay, 8);
    memcpy(k + 13, g_s.snonce, NONCE_LEN);
    wbe16(k + 93, ie);
    if (ie != 0u) { memcpy(k + 95, g_s.rsn_ie, ie); }

    /* MIC 覆盖整条 EAPOL（MIC 字段此时为 0） */
    if (c6_wpa_eapol_key_mic(g_s.kck, KCK_LEN, KI_VER_HMAC_SHA1_AES,
                             e, elen, k + 77) != 0) {
        s3_ets_printf(f_w2_04);
        return;
    }
    /* 首选库路径（真关联后它才是"对"的那条：自动加密/排队/重传）；
     * 未关联态库稳定返回 0x3006(ESP_ERR_WIFI_STATE) ⇒ 退回端口裸 TX，
     * 两者用的是同一套 `ic_tx_pkt`。两条都失败才打 `[w2]m2 tx fail`。 */
    rc = esp_wifi_internal_tx(0, f, (unsigned short)flen);
    itx = rc;
    if (rc != 0) {
        raw = 1;
        flen = 32u + elen;
        rc = supp_raw_tx(elen);
        if (rc != 0) { s3_ets_printf(f_w2_23); }
    }
    g_s.tx_rc = (u32)rc;
    g_s.st = 2u;
    s3_ets_printf(f_w2_05, flen, ie, rc, itx);
    /* §3720 首次发 M2 后把整帧 + PMK/PTK/两个 nonce 一次性转储。
     * 放在发送**之后**，不让串口输出拖慢握手；宿主上用 python 的
     * hashlib/hmac 独立复算 PMK→PTK→MIC 与之逐字节比对。 */
    if (s_dumped == 0u) {
        s_dumped = 1u;
        w2_dump((u32)'M', f, raw ? (32u + elen) : flen);
        w2_dump((u32)'P', g_s.pmk, 32u);
        w2_dump((u32)'K', g_s.kck, KCK_LEN + KEK_LEN + TK_LEN);
        w2_dump((u32)'N', g_s.anonce, NONCE_LEN);
        w2_dump((u32)'S', g_s.snonce, NONCE_LEN);
    }
}

/* §3720 ★★★★★ **Msg1 到了不等于"现在就能发 M2"。**
 *
 * 真板 `/tmp/cap-m2c.txt` 的时序（行号）：
 *      307 [z]9  EAPOL 帧到（len=192 off=60 csi=999）
 *      308 [w2]m1  ← 我们在 RX 钩子里**立刻**处理
 *      312 [w2]rawtx … rc=0
 *      315 [z]5 3 10 0 c001     ← assoc response 这时才进库
 *      317 [v4]wifi|recv assoc
 *      321 [v4]wifi|start 10s connect timer for 4 way handshake
 * 也就是**发 M2 时库里的 station 状态还没进"已关联"**（`vif+152` 是端口
 * 在 [z]5 里刚补的 3，库自己的 `ieee80211_sta_new_state(ic,5,bss)` 还没跑）。
 * `esp_wifi_80211_tx` 此时返回 0 只表示 **eb 入队成功**；MAC 侧对
 * "未关联态的 data 帧"不保证真的发出去（mgmt 帧不受这条限制，所以 AUTH
 * 一直是通的）⇒ AP 收不到 M2、既不回 Msg3 也不再重传 Msg1（真板实证）。
 *
 * 处理：Msg1 到达时**只**做 PTK/M2 构造（st=1 + pending=1），
 * 等端口在库处理完 assoc response 之后回调 `c6_wpa_supp_flush()` 再真发。
 * 兜底：若在 pending 期间 AP 又重传了同一条 Msg1（说明它确实没收到），
 * 就不再等闸门、立刻发。 */
static u8 s_w2_pending;                  /* .bss */
static u8 s_w2_assoc_done;               /* .bss */

void c6_wpa_supp_assoc_done(void);
void c6_wpa_supp_flush(void);

/* 端口在库处理完 assoc response 之后调用（`s3_mgm_probe` 里 s3_mgm_real 之后） */
__attribute__((section(".flash.text"), noinline))
void c6_wpa_supp_assoc_done(void)
{
    s_w2_assoc_done = 1u;
}

/* §3931 只读访问器：给 `s3_direct_ch6_once()` 的握手观察窗口判断进度
 * （0=idle 1=Msg1 2=Msg2 已发 3=Msg3 验过 4=Msg4 已发）。不改变任何行为。 */
int c6_wpa_supp_state(void);
__attribute__((section(".flash.text"), noinline))
int c6_wpa_supp_state(void)
{
    return (int)g_s.st;
}

__attribute__((section(".flash.text"), noinline))
void c6_wpa_supp_flush(void)
{
    if (s_w2_pending == 0u || g_s.st != 1u) { return; }
    s_w2_pending = 0u;
    supp_send_msg2();
}

/* ---- Msg1（AP → STA）------------------------------------------------ */
__attribute__((section(".flash.text"), noinline))
static void supp_rx_msg1(u8 *src, const u8 *eap, u32 len)
{
    const u8 *k = eap + EAPOL_HDR_LEN;
    u32 ki = rbe16(k + 1);
    u32 i;
    static u32 s_m1x;                    /* .bss：重传 Msg1 计数 */
    static u32 s_m1dumped;               /* .bss：Msg1 只转储一次 */

    g_s.n1 = g_s.n1 + 1u;
    /* §3720 **只有"握手已经完整"时才按 replay 去重**，其余一律重算并再回 M2。
     * 原来写的是 `st >= 2 && 同 replay → return`：AP 重传 Msg1（replay 常常
     * 不变）时我们静默丢弃 ⇒ 看起来就像"AP 发了 M1 我们不发 M2"。
     * 现在：
     *   · st>=4（Msg4 已发）且同 replay        → 真重复，丢弃并打 [w2]m1x；
     *   · pending 还没发且同 replay            → AP 在等 M2，立刻发（不等闸门）；
     *   · 其它（含 replay 递增的新一轮）        → 重新派生 PTK 并回 M2。 */
    if (g_s.st >= 4u && memcmp(g_s.replay, k + 5, 8) == 0) {
        if (s_m1x < 8u) {
            s_m1x = s_m1x + 1u;
            s3_ets_printf(f_w2_m1x, g_s.n1,
                          ((u32)g_s.replay[4] << 24) | ((u32)g_s.replay[5] << 16)
                              | ((u32)g_s.replay[6] << 8) | (u32)g_s.replay[7]);
        }
        return;
    }
    if (s_w2_pending != 0u && s_w2_assoc_done == 0u
        && memcmp(g_s.replay, k + 5, 8) == 0) {
        /* AP 重传同一条 Msg1 ⇒ 它确实没收到 M2：不再等 assoc 闸门，立刻发 */
        s_w2_assoc_done = 1u;
        s_w2_pending = 0u;
        supp_send_msg2();
        return;
    }
    if ((u32)(len - EAPOL_HDR_LEN) < EAPOL_KEY_FIXED) { return; }

    memcpy(g_s.replay, k + 5, 8);
    memcpy(g_s.anonce, k + 13, NONCE_LEN);
    if (in_ram((u32)(void *)src) != 0) {
        memcpy(g_s.ap, src, 6);
    } else {
        memcpy(g_s.ap, g_ap_mac, 6);
    }
    s3_ets_printf(f_w2_06,
                  ki,
                  ((u32)g_s.replay[0] << 24) | ((u32)g_s.replay[1] << 16)
                      | ((u32)g_s.replay[2] << 8) | (u32)g_s.replay[3],
                  ((u32)g_s.replay[4] << 24) | ((u32)g_s.replay[5] << 16)
                      | ((u32)g_s.replay[6] << 8) | (u32)g_s.replay[7],
                  ((u32)g_s.anonce[0] << 24) | ((u32)g_s.anonce[1] << 16)
                      | ((u32)g_s.anonce[2] << 8) | (u32)g_s.anonce[3],
                  ((u32)g_s.anonce[4] << 24) | ((u32)g_s.anonce[5] << 16)
                      | ((u32)g_s.anonce[6] << 8) | (u32)g_s.anonce[7],
                  (u32)g_s.st);

    supp_make_pmk();
    if (g_s.pmk_ok == 0u) { return; }

    /* SNonce：ANonce/replay 都混进去，保证每次握手都是新的 */
    g_s.rng ^= ((u32)g_s.anonce[0] << 24) | ((u32)g_s.anonce[1] << 16)
             | ((u32)g_s.anonce[2] << 8) | (u32)g_s.anonce[3];
    g_s.rng ^= ((u32)g_s.replay[4] << 24) | ((u32)g_s.replay[5] << 16)
             | ((u32)g_s.replay[6] << 8) | (u32)g_s.replay[7];
    for (i = 0u; i < NONCE_LEN; i += 4u) {
        u32 v = supp_rand();

        g_s.snonce[i + 0u] = (u8)(v & 0xFFu);
        g_s.snonce[i + 1u] = (u8)((v >> 8) & 0xFFu);
        g_s.snonce[i + 2u] = (u8)((v >> 16) & 0xFFu);
        g_s.snonce[i + 3u] = (u8)((v >> 24) & 0xFFu);
    }
    g_s.ver = (u8)(ki & 7u);
    g_s.st = 1u;

    supp_load_rsn_ie();
    supp_make_ptk();
    s3_ets_printf(f_w2_07,
                  ((u32)g_s.kck[0] << 8) | (u32)g_s.kck[1],
                  ((u32)g_s.tk[0] << 8) | (u32)g_s.tk[1]);
    /* §3720 Msg1 整条 EAPOL 转储（含 KeyInfo / replay / ANonce / key data），
     * 必须在 M2 之前做：`eap` 指向 RX 环形缓冲，发送动作可能让 DMA 复用。 */
    if (s_m1dumped == 0u) {
        s_m1dumped = 1u;
        s3_ets_printf(f_w2_23b, len, rbe16((const u8 *)k + 93));
        w2_dump((u32)'I', (const u8 *)eap, (len + 15u) & ~15u);
    }
    if (s_w2_assoc_done != 0u) {
        s_w2_pending = 0u;
        supp_send_msg2();
    } else {
        s_w2_pending = 1u;
    }
}

/* ---- Msg3（AP → STA）------------------------------------------------ */
__attribute__((section(".flash.text"), noinline))
static void supp_rx_msg3(u8 *src, const u8 *eap, u32 len)
{
    u8 mic[16];
    u8 rp[8];
    u32 ki;
    u32 ver;
    u32 kdlen;
    u32 dlen;
    u8 *kd;
    u8 plain[72];
    u32 keyidx = 0u;
    u32 tx = 1u;
    u32 glen = 0u;
    u32 i;
    int rc;

    (void)src;
    g_s.n3 = g_s.n3 + 1u;
    if (g_s.st < 2u || g_s.pmk_ok == 0u) { return; }
    /* 同一个 Msg3 被重复交付（RX 轮询会反复看到同一描述符）→ 只处理一次 */
    if (g_s.st >= 4u && memcmp(g_s.rp3, eap + EAPOL_HDR_LEN + 5, 8) == 0) {
        return;
    }
    if (len < EAPOL_HDR_LEN + EAPOL_KEY_FIXED) { return; }
    if (len > sizeof(g_s.frm)) { len = (u32)sizeof(g_s.frm); }

    ki = rbe16(eap + EAPOL_HDR_LEN + 1);
    ver = ki & 7u;
    if (ver != KI_VER_HMAC_SHA1_AES) {
        s3_ets_printf(f_w2_08, ver);
        return;
    }
    /* ANonce 必须与 Msg1 一致 */
    if (memcmp(g_s.anonce, eap + EAPOL_HDR_LEN + 13, NONCE_LEN) != 0) {
        s3_ets_printf(f_w2_09);
        return;
    }
    /* 校验 MIC：整条 EAPOL 拷出来、MIC 字段清零后重算 */
    memcpy(g_s.frm, eap, len);
    memset(g_s.frm + EAPOL_HDR_LEN + 77, 0, 16);
    if (c6_wpa_eapol_key_mic(g_s.kck, KCK_LEN, (int)ver, g_s.frm, len, mic) != 0) {
        return;
    }
    if (memcmp(mic, eap + EAPOL_HDR_LEN + 77, 16) != 0) {
        s3_ets_printf(f_w2_10,
                      ((u32)mic[0] << 8) | (u32)mic[1],
                      ((u32)(u8)eap[EAPOL_HDR_LEN + 77] << 8)
                          | (u32)(u8)eap[EAPOL_HDR_LEN + 78]);
        return;
    }
    memcpy(rp, eap + EAPOL_HDR_LEN + 5, 8);
    memcpy(g_s.rp3, rp, 8);
    kdlen = rbe16(eap + EAPOL_HDR_LEN + 93);
    s3_ets_printf(f_w2_11, ki, kdlen);

    /* KeyData：ENCR_KEY_DATA 时是 RFC3394 包起来的 KDE 列表 */
    dlen = kdlen;
    kd = g_s.frm + EAPOL_HDR_LEN + EAPOL_KEY_FIXED;
    if ((ki & KI_ENC) != 0u) {
        u32 n;

        if (kdlen < 16u || (kdlen & 7u) != 0u || kdlen > 72u) {
            s3_ets_printf(f_w2_12, kdlen);
            return;
        }
        n = kdlen / 8u - 1u;
        if (c6_aes_unwrap(g_s.kek, KEK_LEN, (int)n, kd, plain) != 0) {
            s3_ets_printf(f_w2_13);
            return;
        }
        dlen = kdlen - 8u;
        kd = plain;
    }
    /* 找 GTK KDE：dd <len> 00 0f ac 01 <keyid> <reserved> <gtk...> */
    i = 0u;
    while (i + 2u <= dlen) {
        u32 id = (u32)kd[i];
        u32 l = (u32)kd[i + 1u];

        if (i + 2u + l > dlen) { break; }
        if (id == 0xDDu && l >= 8u && kd[i + 2u] == 0x00u
            && kd[i + 3u] == 0x0Fu && kd[i + 4u] == 0xACu
            && kd[i + 5u] == 0x01u) {
            keyidx = (u32)kd[i + 6u] & 3u;
            tx = ((u32)kd[i + 6u] & 4u) ? 1u : 0u;
            glen = l - 6u;
            if (glen > 16u) { glen = 16u; }
            memcpy(g_s.gtk, kd + i + 8u, glen);
            s3_ets_printf(f_w2_14, keyidx, tx, glen);
        }
        i = i + 2u + l;
    }
    g_s.st = 3u;

    /* ---- Msg4（STA → AP）：KeyInfo = (Msg3 & SECURE) | ver | TYPE | MIC ---- */
    {
        u8 *f = g_s.frm;
        u8 *e = f + 14;
        u8 *k = e + EAPOL_HDR_LEN;
        u32 elen = EAPOL_HDR_LEN + EAPOL_KEY_FIXED;

        memcpy(f, g_s.ap, 6);
        memcpy(f + 6, g_sta_mac, 6);
        f[12] = 0x88u;
        f[13] = 0x8Eu;
        e[0] = 1u;
        e[1] = 3u;
        wbe16(e + 2, EAPOL_KEY_FIXED);
        memset(k, 0, EAPOL_KEY_FIXED);
        k[0] = 2u;
        wbe16(k + 1, (ki & KI_SECURE) | (ver & 7u) | KI_TYPE | KI_MIC);
        memcpy(k + 5, rp, 8);
        if (c6_wpa_eapol_key_mic(g_s.kck, KCK_LEN, (int)ver, e, elen, k + 77) != 0) {
            return;
        }
        rc = esp_wifi_internal_tx(0, f, (unsigned short)(14u + elen));
        if (rc != 0) {
            /* §3701 同 Msg2：未关联态库返回 0x3006 ⇒ 走端口裸 TX。 */
            rc = supp_raw_tx(elen);
            if (rc != 0) { s3_ets_printf(f_w2_24); }
        }
        g_s.tx_rc = (u32)rc;
        g_s.n4 = g_s.n4 + 1u;
        g_s.st = 4u;
        s3_ets_printf(f_w2_15, 14u + elen, rc);
    }

    /* ---- 装 key：PTK 先按 RX 装、再激活 TX；GTK 按 GROUP|RX ---- */
    {
        u8 seq[6];
        u32 z;

        for (z = 0u; z < 6u; z++) { seq[z] = 0u; }
        rc = esp_wifi_set_sta_key_internal(ALG_CCMP, g_s.ap, 0, 1, seq, 6u,
                                           g_s.tk, TK_LEN,
                                           KF_PAIRWISE | KF_RX);
        s3_ets_printf(f_w2_16, rc);
        rc = esp_wifi_set_sta_key_internal(ALG_CCMP, g_s.ap, 0, 1, seq, 6u,
                                           g_s.tk, TK_LEN,
                                           KF_MODIFY | KF_PAIRWISE | KF_RX | KF_TX);
        s3_ets_printf(f_w2_17, rc);
        if (glen != 0u) {
            rc = esp_wifi_set_sta_key_internal(ALG_CCMP, g_s.ap, (int)keyidx,
                                               (int)tx, seq, 6u, g_s.gtk,
                                               glen, KF_GROUP | KF_RX);
            s3_ets_printf(f_w2_18, rc);
        }
    }

    /* 握手完成 → 让库自己走 cnx_auth_done（connect status → 1） */
    rc = esp_wifi_auth_done_internal();
    s3_ets_printf(f_w2_19, rc);
}

/* ---- 统一入口（3 参数版本：库的 wpa_funcs.wpa_sta_rx_eapol 语义）------ */
__attribute__((section(".flash.text"), noinline))
int c6_wpa_sm_rx_eapol(u8 *src, u8 *buf, u32 len)
{
    u32 ki;
    u32 tlen;

    if (buf == 0 || len < EAPOL_HDR_LEN + EAPOL_KEY_FIXED) { return 0; }
    if (buf[1] != 3u) { return 0; }                  /* 只处理 EAPOL-Key */
    /* ★ EAPOL 头的长度字段才是"这一帧有多长"。RX 钩子传进来的 `len` 是
     * DMA 缓冲长度（1600 量级），绝不能拿它当帧长算 MIC。 */
    tlen = EAPOL_HDR_LEN + rbe16(buf + 2);
    if (tlen > len) { return 0; }
    if (tlen < EAPOL_HDR_LEN + EAPOL_KEY_FIXED) { return 0; }
    ki = rbe16(buf + EAPOL_HDR_LEN + 1);
    if ((ki & KI_TYPE) == 0u) { return 0; }          /* group key 握手先不管 */

    if ((ki & KI_MIC) != 0u) {
        supp_rx_msg3(src, buf, tlen);
    } else if ((ki & KI_ACK) != 0u) {
        supp_rx_msg1(src, buf, tlen);
    } else {
        return 0;
    }
    return 1;                                        /* 1 = 已消费 */
}

/* 4 参数版本：`struct wpa2_funcs.wpa2_sm_rx_eapol` */
__attribute__((section(".flash.text"), noinline))
static int c6_wpa2_sm_rx_eapol(u8 *src, u8 *buf, u32 len, u8 *bssid)
{
    (void)bssid;
    return c6_wpa_sm_rx_eapol(src, buf, len);
}

__attribute__((section(".flash.text"), noinline))
static int c6_wpa2_start(void)
{
    return 0;
}

__attribute__((section(".flash.text"), noinline))
static u8 c6_wpa2_get_state(void)
{
    return g_s.st;
}

__attribute__((section(".flash.text"), noinline))
static int c6_wpa2_init_cb(void)
{
    return 0;
}

__attribute__((section(".flash.text"), noinline))
static void c6_wpa2_deinit(void)
{
    g_s.st = 0u;
}

/* `struct wpa2_funcs`（IDF esp_wifi_driver.h:153，5 个指针） */
struct c6_wpa2_funcs {
    int (*rx_eapol)(u8 *src, u8 *buf, u32 len, u8 *bssid);
    int (*start)(void);
    u8  (*get_state)(void);
    int (*init)(void);
    void (*deinit)(void);
};

__attribute__((section(".flash.rodata")))
static const struct c6_wpa2_funcs g_wpa2_funcs = {
    c6_wpa2_sm_rx_eapol,
    c6_wpa2_start,
    c6_wpa2_get_state,
    c6_wpa2_init_cb,
    c6_wpa2_deinit
};

int c6_wpa_sm_rx_eapol(u8 *src, u8 *buf, u32 len);
void c6_wpa_supp_init(void);

/* §3700 自检：拿一条**合成**的 Msg1 走一遍公开入口，验证
 *   dispatch → PBKDF2(PMK) → PRF-512(PTK) → Msg2 构造/MIC → 发包
 * 整条链路。真板上 AP 不回 AUTH ⇒ 永远收不到真 Msg1，
 * 这一步把"我方代码对不对"和"空口上有没有 AP"彻底分开：
 * 打了 `[w2]st ...` + `[w2]m1/m2` ⇒ 代码链路通；
 * 只缺 `[w2]m1` 而 AUTH 无响应 ⇒ 是 AP/信道问题。
 * 合成 replay 用 F0F0F0F001，跑完立刻清状态，不会污染真握手。
 *
 * §3701 ★ **默认关闭**（`-DS3_WPA_SELFTEST` 才编译/调用）。
 * 打开时它会在每次 connect 前伪造一条 Msg1 ⇒ 抓包里 `[w2]m1` 真假难辨，
 * 而本轮判据正是"真 Msg1 的 replay/ANonce 是否随 AP 递增"。
 * 关掉后 `[w2]m1` 出现就一定是空口上的真帧。 */
#if 1 /* §3812 常开：AP 缺席时用它把 M2 的 TX 链路逼出来 */
__attribute__((section(".flash.text"), noinline))
static void supp_selftest(void)
{
    u8 *f = g_s.frm;
    u8 *e = f + 14;
    u8 *k = e + EAPOL_HDR_LEN;
    u32 i;

    memset(f, 0, 14u + EAPOL_HDR_LEN + EAPOL_KEY_FIXED);
    memcpy(f, g_ap_mac, 6);
    memcpy(f + 6, g_sta_mac, 6);
    f[12] = 0x88u;
    f[13] = 0x8Eu;
    e[0] = 1u;
    e[1] = 3u;
    wbe16(e + 2, EAPOL_KEY_FIXED);
    k[0] = 2u;
    wbe16(k + 1, KI_VER_HMAC_SHA1_AES | KI_TYPE | KI_ACK);
    for (i = 0u; i < 8u; i++) {
        k[5u + i] = (u8)(0xF0u + i);
    }
    for (i = 0u; i < NONCE_LEN; i++) {
        k[13u + i] = (u8)(0x11u * (i + 1u));
    }
    s3_ets_printf(f_w2_21);
    (void)c6_wpa_sm_rx_eapol((u8 *)(void *)g_ap_mac, e,
                             EAPOL_HDR_LEN + EAPOL_KEY_FIXED);
    s3_ets_printf(f_w2_22, (u32)g_s.st);
    /* §3812 **在清状态之前把 M2 真发出去**：此时 assoc 闸门没开
     * （`s_w2_assoc_done == 0`），消息被 rx_msg1 挂成 pending，
     * 这里直接 flush ⇒ 走 supp_send_msg2 → supp_raw_tx → 空口。
     * 目的：AP 缺席时也能验证 "data eb 能不能进 MAC"。 */
    if (g_s.st == 1u) { c6_wpa_supp_flush(); }
    s3_ets_printf(f_w2_26);
    memset(&g_s, 0, sizeof g_s);
    g_s.rng = 0x9E3779B9u;
    memcpy(g_s.ap, g_ap_mac, 6);
}
#endif

/* §3812 导出给 wifi_glue.c 的扫描循环调用（一次性）。 */
__attribute__((section(".flash.text"), noinline))
void c6_wpa_supp_selftest(void)
{
    supp_selftest();
}

/* 注册只需一次：重复调用会把正在进行的握手状态清掉。
 * 计数器必须自己占一段 DRAM（.flash.text 不可写）—— 仍放 .extheap。
 *
 * §3701 ★★★★★ **`.extheap` 是 `(NOLOAD)`（port/s3/link.ld:181），
 * 上电内容**不确定**，不是 0。** 所以原来那个 `if (s_w2_inited != 0) return;`
 * 在真板上会**第一次调用就返回**：整个 capture 里没有一行 `[w2]`，
 * `[z]c` 的 `g_ic+0x1b8` 一直是 0 —— supplicant 从未注册、`g_s` 从未初始化
 * （`g_s.ap` 全 0，裸 TX 的 addr1 也就全 0）。
 * 改成魔数判据：只有**我们自己写过**的魔数才算"已初始化"。
 *
 * §3711 ★★★★★ **魔数放在 .extheap 里仍然不够 —— 必须放 `.bss`。**
 *
 * 真板实证（`/tmp/cap-assoc4.txt`，rst:0x15 = USB_UART_CHIP_RESET 是**热复位**，
 * DRAM 内容保留）：本 boot **一行 `[w2]reg` 都没有**，而 `[w2]m1 … st=2`、
 * `[w2]rawtx … sq=21`、且**没有 `[w2]pmk` 行** ⇒ 上一轮写进去的魔数还在，
 * `c6_wpa_supp_init()` 第一次调用就早退：
 *   · `g_s` 是上一轮的垃圾 ⇒ `g_s.pmk_ok != 0` ⇒ `supp_make_pmk()` 直接 return
 *     ⇒ PMK/PTK 全错 ⇒ Msg3 的 MIC 必校验失败；
 *   · `g_s.txseq = 21`（Msg2 的 802.11 序列号从 21 开始）；
 *   · `g_s.st = 2`（Msg1 还没到时状态就已经是"Msg2 已发"）；
 *   · wpa2 回调表从未注册（`g_ic+0x1b8 == 0`），只在 RX 钩子里硬调入口，
 *     `esp_wifi_auth_done_internal()` 也就无从生效。
 *
 * `.bss` 每次启动都由 C 运行时清零（link.ld: 只有 `.extheap` 是 NOLOAD），
 * 于是"每次上电恰好初始化一次"，多次上电行为一致；同一次上电内重复调用
 * 仍由魔数挡住（不会把进行中的握手状态清掉）。
 * `.bss` 余量：`_bss_end=0x3fcdb762`、断言上限 `_stack_top-0x1000=0x3fcdc000`
 * ⇒ 还有 ~2.2KB，4 字节开销可忽略。 */
#define W2_INIT_MAGIC 0x57443249u       /* 'W','D','2','I' */
static u32 s_w2_inited;                 /* ★ .bss（每次启动清零），不是 .extheap */

/* handoff 之前调用：清状态 + 注册 wpa2 回调表（幂等） */
__attribute__((section(".flash.text"), noinline))
void c6_wpa_supp_init(void)
{
    int r;
    u32 b18;

    if (s_w2_inited == W2_INIT_MAGIC) { return; }
    s_w2_inited = W2_INIT_MAGIC;
    memset(&g_s, 0, sizeof g_s);
    g_s.rng = 0x9E3779B9u;
    memcpy(g_s.ap, g_ap_mac, 6);
    r = esp_wifi_register_wpa2_cb_internal((void *)&g_wpa2_funcs);
    b18 = *(volatile u32 *)(void *)(g_ic + 0x1B8u);
    s3_ets_printf(f_w2_20, r,
                  (u32)(void *)&g_wpa2_funcs, b18);
    /* §3730 ★★★★★ **PMK 预计算（把 4096 轮 PBKDF2 挪出握手窗口）。**
     * 原来 `supp_make_pmk()` 只在 Msg1 到达时才跑（`supp_rx_msg1` 里），
     * 也就是在 `[w2]m1` 与 `[w2]m2` 之间多算了 ~20ms 的 SHA1；这段时间
     * 里 RX 钩子占着上下文，任何来自主机的 USB 复位（`rst:0x15
     * USB_UART_CHIP_RESET`）都会把刚收到的 ANonce/replay 一起丢掉，
     * 而 AP 的重传窗口只有 ~1s。这里在 handoff 之前（AUTH 之前）就先算好
     * 缓存在 `g_s.pmk` + `g_s.pmk_ok`（两者都在 `.extheap`，每次
     * `c6_wpa_supp_init` 的 memset 之后重新填），握手路径只剩
     * PRF-512(PTK) + HMAC-SHA1(MIC)。
     * 失败也不致命：`supp_rx_msg1` 里仍会再试一次 `supp_make_pmk()`。 */
    supp_make_pmk();
    /* §3812 自检改由扫描循环在 AUTH 发出之后触发一次
     * （那时 `*(vif+228)` 才可能就绪），这里不再调用。 */
}
