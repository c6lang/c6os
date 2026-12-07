> **已归档（2026-12-07）**：本文件描述的是同一块 ESP32-S3、同一根天线下的 IDF 参考镜像一次性真值测量，现行文档是 [docs/refs/cache-error-observability.md](../refs/cache-error-observability.md)。

# IDF 参考镜像真值（同一块 ESP32-S3、同一根天线）

对照实验：把 `tools/idf_https_reference`（官方 IDF station 例程 + HTTPS GET）
烧到板上，抓 200 s；然后把 c6LOS 完整恢复。

- IDF 镜像：bootloader@0x0 (20768 B)、分区表@0x8000 (3072 B)、app@0x10000 (935648 B → 0xF46E0)
- 备份/恢复：`read-flash 0x0 0xF5000 /tmp/c6los-pre-idf.bin`（1003520 B，
  sha256 `0dd7688f30cd3524fac915d85379f933ba901b87e04fff2afd2a2c60bcd9e379`）
- 恢复验证：`RESTORE_FULL_CMP_OK` + `RESTORE_BOOT_CMP_OK`，重启后 c6LOS 正常启动

## 真值（`/tmp/cap-idf2.txt`）

```
I (312) wifi:mode : sta (cc:8d:a2:ec:99:c4)
I (332) wifi:new:<6,1>, old:<1,0>, ap:<255,255>, sta:<6,1>, prof:1, snd_ch_cfg:0x0
I (332) wifi:state: init -> auth (0xb0)
I (332) wifi:state: auth -> assoc (0x0)
I (342) wifi:state: assoc -> run (0x10)
I (362) wifi:connected with weforpay.com, aid = 1, channel 6, 40U, bssid = dc:d8:7c:5a:7a:46
I (362) wifi:security: WPA2-PSK, phy: bgn, rssi: -73, cipher(pairwise:0x3, group:0x3), pmf:0
I (412) wifi:<ba-add>idx:0 (ifx:0, dc:d8:7c:5a:7a:46), tid:6, ssn:2, winSize:64
I (432) wifi:AP's beacon interval = 102400 us, DTIM period = 1
I (1442) esp_netif_handlers: sta ip: 192.168.68.120, mask: 255.255.255.0, gw: 192.168.68.1
I (4372) https: HTTP status=200 content_length=130023 BODY(600): ... <title>腾讯网</title>
```

## 结论

| 项 | 真值 |
|---|---|
| AP 是否在空口 | **在** |
| BSSID | `dc:d8:7c:5a:7a:46`（与我们配置的完全一致，没有变） |
| 信道 / 带宽 | **ch6 / HT40 upper（40U，中心 8）** |
| RSSI | **-73 dBm** |
| 安全 | WPA2-PSK，pairwise/group 均 0x3（CCMP），pmf=0 |
| Beacon 间隔 | 102400 us（100 TU），DTIM 1 |
| STA MAC | `cc:8d:a2:ec:99:c4`（与 c6LOS 一致） |
| 连接耗时 | ~30 ms（`new:<6,1>` → auth → assoc → run） |
| DHCP | ~1.0 s 拿到 `192.168.68.120` |
| HTTPS | `status=200`，`<title>腾讯网</title>` |

⇒ **硬件/天线/PHY/目标 AP 全部正常，IDF 用同一套 `libnet80211.a` 二进制
30 ms 就连上**。c6LOS 侧在 ch6 上收不到该 AP 的信标、AUTH 也无回应，
问题在 c6LOS 的 RX/TX 路径（非环境、非 BSSID 配置错误）。

## 对照要点

1. **BSSID/信道没有变**：之前"目标 AP 不在空口"的判断被这次对照推翻。
   c6LOS 的 `[cs] HIT=0` / `[pr] hit=0` 是**我们自己收不到**，不是它不在。
2. **HT40 upper**：IDF 用 `40U`（主信道 6、中心 8）。c6LOS 侧需核对
   PHY 的信道/带宽配置与 `phy_get_freq` 实测值。
3. **RSSI -73** 比 c6LOS 扫到的多数 AP（-78…-96）都强，不存在灵敏度不足。
4. 下一步取证方向：ch6 定频 10 s 逐帧 dump，确认目标是"RX 收不到"还是
   "收到但被丢"；同时打印 AUTH 帧 hex 确认 TX 侧帧格式/信道。
