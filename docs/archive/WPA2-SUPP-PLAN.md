> **已归档（2026-12-07）**：本文件描述的是WPA2-PSK 最小 supplicant 的设计稿，现行文档是 [port/s3/wpa_supp.c](../../port/s3/wpa_supp.c)。

# WPA2-PSK 最小 supplicant —— 设计（通往 GOT_IP 的最后一段）

## 目标
让 c6LOS 自己完成 WPA2-PSK 四步握手，使 `connect status` 变 1、链路可用，
从而进入 DHCP 拿 `GOT_IP 192.168.68.120`，最终 `https://www.qq.com` 返回
`status=200` 与 `<title>腾讯网</title>`。

## 现状（已证据化）
- AUTH 成功、assoc response 到达并被库接受（`[z]5 9 10 0 c001`），库打印
  `recv assoc` + `start 10s connect timer for 4 way handshake`（`cap-a9-2.txt`）。
- beacon 崩溃已消（`TRAP=0`），严格 IE 链校验 + beacon 时间戳回填（`20e420d`）。
- 端口从未注册 supplicant ⇒ `g_ic+0x1b8 == 0` ⇒ 库的 `sta_rx_eapol`
  收到 EAPOL 也无处投递（`[z]c` 全 0 实证）。
- `g_ic+0x1FC`（库读的认证模式字节）= 0 ⇒ `cnx_auth_done` 永不执行 ⇒
  `connect status` 永远 0（端口写的是 `+0x1FD/+0x1FE`）。

## 关键契约（已核实）
- `struct wpa2_funcs`（IDF `esp_wifi_driver.h:153`）：
  ```c
  int (*wpa2_sm_rx_eapol)(u8 *src, u8 *buf, u32 len, u8 *bssid);
  int (*wpa2_start)(void);
  u8  (*wpa2_get_state)(void);
  int (*wpa2_init)(void);
  void (*wpa2_deinit)(void);
  ```
- 注册：`esp_wifi_register_wpa2_cb_internal(&fns)`（镜像内 `0x4203fb04`）。
- RX：库 `sta_rx_eapol`（`0x403837cc`）在 `g_ic+0x1b8 != 0` 时回调。
- TX：`esp_wifi_internal_tx(0, buf, len)`（`0x40383ebc`），buf = 14 B 以太网头
  （dst=BSSID / src=STA MAC / ethertype `0x888e`）+ EAPOL 帧。
- 装钥：`esp_wifi_set_sta_key_internal(alg, addr, key_idx, set_tx, seq,
  seq_len, key, key_len, key_flag)`（`0x42040208`）。
- 口令：SSID `weforpay.com` / passphrase `weforpay`（`tools/idf_https_reference/sdkconfig:992`）。

## 分解
1. **M1 接线**：`port/s3/wpa_supp.c` 实现 5 个回调，`wpa2_init` 里算 PMK
   （PBKDF2-SHA1，4096 轮，已由 `c6_pbkdf2_sha1` 提供）并注册；assoc 后调
   `wpa2_start`。验收：`[z]c` 显示 `g_ic+0x1b8 != 0`，`wpa2_sm_rx_eapol` 被调用
   （打印 KeyInfo / ANonce / replay）。
2. **M2 Msg2**：补 PRF-512 与 `wpa_eapol_key_mic`（HMAC-SHA1，key info bit8=0
   时）与 RSN IE；发 Msg2。验收：AP 回 Msg3（而非重传 Msg1）。
3. **M3 Msg3/Msg4**：校验 Msg3 MIC、AES key unwrap 取 GTK、装 PTK/GTK、发 Msg4。
   验收：`[z]b` 的 `cst` 到 1 / 库打印 connect status 0 -> 1。
4. **M4 稳定 + DHCP**：连接维持，起 tcpip 线程（栈预算：wifi 主任务 12288→7168）
   拿 GOT_IP。

## 验收标准（硬）
- `GOT_IP 192.168.68.120`（c6LOS 自己打印）
- `[https] status=200` 且响应含 `<title>腾讯网</title>`
- 全程 `rst:0xc=0`、`TRAP=0`

## 风险
- `esp_wifi_internal_tx` 依赖 netif 上下文，可能不可用 ⇒ 退路：自建 802.11 data
  帧走已证明的 `ic_tx_pkt` 裸发路径。
- Msg3 的 key data 可能被硬件 CCMP 处理，软件 unwrap 与硬件路径需实测确认。
- `c6_ccmp_decrypt/encrypt` 仍是 return -1 的桩；若硬件卸载生效则不需要。
- 栈池只剩 3840 B，tcpip 需 8192 B（见 `/tmp/tcpip-thread-fix.md`）。
