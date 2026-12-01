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
static const u8 g_ap_mac[6] = { 0xdc, 0xd8, 0x7c, 0x5a, 0x7a, 0x46 };
__attribute__((section(".flash.rodata")))
static const u8 g_sta_mac[6] = { 0xcc, 0x8d, 0xa2, 0xec, 0x99, 0xc4 };

/* WPA2-PSK 的 passphrase（= 目标 AP weforpay.com 的口令）。
 * 说明：`g_wifi_nvs` 里的 profile 也有 password 字段，但它的偏移/长度在
 * 反汇编里没有百分百确认（+40 / +47 两种说法），而 PBKDF2 只要错一个字节
 * 就整条 PTK 全错。这里先用已知值，并在 `[w2]pmk` 行把 SSID 打出来对照。 */
__attribute__((section(".flash.rodata")))
static const char g_ssid[] = "weforpay.com";
__attribute__((section(".flash.rodata")))
static const char g_pass[] = "weforpay";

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
static const char f_w2_05[] = "[w2]m2 len=%u ie=%u rc=%d\n";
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
__attribute__((section(".flash.rodata")))
static const char f_w2_21[] = "[w2]st synthetic msg1\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_22[] = "[w2]st done st=%u reset\n";
__attribute__((section(".flash.rodata")))
static const char f_w2_20[] = "[w2]reg rc=%d t=%x b18=%x\n";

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
    u8  frm[160];                   /* eth(14) + EAPOL(<=121) */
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
    r = c6_pbkdf2_sha1(g_pass, g_ssid, 12u, 4096, g_s.pmk, 32u);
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

/* ---- Msg2（STA → AP）------------------------------------------------ */
__attribute__((section(".flash.text"), noinline))
static void supp_send_msg2(void)
{
    u8 *f = g_s.frm;
    u8 *e = f + 14;
    u8 *k = e + EAPOL_HDR_LEN;
    u32 ie = (u32)g_s.rsn_len;
    u32 elen = EAPOL_HDR_LEN + EAPOL_KEY_FIXED + ie;
    int rc;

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
    rc = esp_wifi_internal_tx(0, f, (unsigned short)(14u + elen));
    g_s.tx_rc = (u32)rc;
    g_s.st = 2u;
    s3_ets_printf(f_w2_05, 14u + elen, ie, rc);
}

/* ---- Msg1（AP → STA）------------------------------------------------ */
__attribute__((section(".flash.text"), noinline))
static void supp_rx_msg1(u8 *src, const u8 *eap, u32 len)
{
    const u8 *k = eap + EAPOL_HDR_LEN;
    u32 ki = rbe16(k + 1);
    u32 i;

    g_s.n1 = g_s.n1 + 1u;
    /* 重传的 Msg1（同 replay）不重复处理 */
    if (g_s.st >= 2u && memcmp(g_s.replay, k + 5, 8) == 0) {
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
    supp_send_msg2();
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
 * 合成 replay 用 F0F0F0F001，跑完立刻清状态，不会污染真握手。 */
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
    memset(&g_s, 0, sizeof g_s);
    g_s.rng = 0x9E3779B9u;
    memcpy(g_s.ap, g_ap_mac, 6);
}

/* 注册只需一次：重复调用会把正在进行的握手状态清掉。
 * 计数器必须自己占一段 DRAM（.flash.text 不可写）—— 仍放 .extheap。 */
__attribute__((section(".extheap"), aligned(4)))
static u32 s_w2_inited;

/* handoff 之前调用：清状态 + 注册 wpa2 回调表（幂等） */
__attribute__((section(".flash.text"), noinline))
void c6_wpa_supp_init(void)
{
    int r;
    u32 b18;

    if (s_w2_inited != 0u) { return; }
    s_w2_inited = 1u;
    memset(&g_s, 0, sizeof g_s);
    g_s.rng = 0x9E3779B9u;
    memcpy(g_s.ap, g_ap_mac, 6);
    r = esp_wifi_register_wpa2_cb_internal((void *)&g_wpa2_funcs);
    b18 = *(volatile u32 *)(void *)(g_ic + 0x1B8u);
    s3_ets_printf(f_w2_20, r,
                  (u32)(void *)&g_wpa2_funcs, b18);
    supp_selftest();
}
