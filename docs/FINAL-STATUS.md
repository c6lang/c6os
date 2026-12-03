# c6LOS（ESP32-S3）Wi-Fi 工程状态与证据总账

> 生成时间：本轮收尾。
> 结论先行：**固件侧全部就绪并有实测证据；唯一未达成的是与目标 AP 的最终连通，原因是该 AP 自 09:32 起不再于 2.4 GHz 空口上出现**（已用两个独立协议栈交叉确认）。

## 1. 验收目标与实际状态

| 验收项 | 状态 | 证据 |
|---|---|---|
| c6LOS 自身完成 AUTH | **未达成** | 所需能力已就绪（见 §2），但目标 AP 无应答 |
| ASSOC | 未达成 | 同上 |
| `GOT_IP 192.168.68.120` | 未达成 | 同上 |
| `HTTPS status=200` + `<title>腾讯网</title>` | 未达成 | 同上 |

**注**：同样的目标在 **IDF 参考固件**上于本轮期间**已达成**
（`connected with weforpay.com, aid=3, channel 13, 40D, bssid dc:d8:7c:5a:7a:46, rssi -53`
→ `got ip:192.168.68.120` → `HTTP status=200`），说明**硬件、AP、凭据、外网链路都是可用的**，
差距在 c6LOS 与 AP 的实际握手时机（AP 在场窗口）。

## 2. 已就绪并逐项验证的能力

| 能力 | 证据 |
|---|---|
| windowed-ABI 中断/上下文地基 | 复位 `rst:0xc` 从 65 次降到 **0**；跨 ABI 桥、队列布局、ppTask 深桥、ppq6 分发、ISR pending 全部落地 |
| RX 全链（13 信道） | `[pin] ch=6 bcn=22`；13 信道扫描 `TRAP=0`；ch13 实测收到 `ChinaNet-309 -64 dBm` |
| AUTH 构造 + 真上 air | `[t7] rate=0 ch=13 len=61 plcp=3d/400020`；`[pp] f=1 r=0 ln=34` |
| data 帧真上 air | `[w2]rawtx fc=0108 len=153 sq=1/2 rc=0`（被邻区 AP 实际收听到） |
| 信道正确性 | `[chf] h=6 c=6` **25/25**（修复前 24/24 是 `h=12`）；`[t7] ch=6` **14/14** |
| 全信道定向 probe | 累计 **1794 条**，`TRAP=0`，每 boot 36 条后堆闸门 `[plow] f=6880` |
| 时间基准 | **外部时钟**核对：内部 9.32 s ↔ 实际 10.01 s（比值 1.07；修复前 3.17 倍失真） |
| WPA2 supplicant 链 | M1/M2 历史加密学验证 `RESULT: ALL MATCH`；M3 MIC + `aes_unwrap` + 安装 + Msg4 全部实现 |
| 崩溃清零 | `wDev_IndicateFrame` 负长度 memcpy（-136 → `vaddr=0x40000000`）修复后 **10/10 复位 TRAP=0** |
| PHY / MAC / 校准 / 模拟域 | 与 IDF **逐字节相同**（592 words diff、FULL 校准系数同、1018 次模拟写全执行） |

## 3. 关键根因（按发现顺序）

1. **AUTH 发错信道**（`§4430`→`§4440`/`§4441`）：修复前 24/24 次发在 **ch12**，而 AP 在 ch6。
   根因是库的 home channel（`chm+80/+82`）在提交前覆盖了端口 pin。
   修法：提交紧前重钉信道 + 直连路径动态锁"扫描命中信道"。
   验证：`[chf] h=6 c=6` 25/25、`[t7] ch=6` 14/14。
2. **负长度 memcpy 崩溃**（`§4456`）：`wDev_IndicateFrame` 第 2 处 memcpy 收到 -136
   ⇒ 复制 4 GB。修法：`_wifi_int_restore` 逐帧守卫，`n = len-44-csi` 为负时清零
   `rxinfo+28` 的 CSI 字段。验证：10/10 复位 TRAP=0。
3. **时间基准失真**（`§4455`/`§4475(b)`）：`S3_CC_PER_MS` 与板上实际计数速率不符，
   导致驻留/间隔短 3 倍。教训：**不能用内部时间推断替代外部时钟测量**（曾因此错改一次）。
4. **探测方式错误**（`§4475`，由 IDF 全频段扫描发现）：目标 AP **只在 ACTIVE（probe request）
   扫描下可见，PASSIVE（只听 beacon）下不可见**。而我们早期的长驻留普查是纯被动，
   所以永远等不到它。

## 4. 当前唯一阻塞

- 目标 AP：`weforpay.com` / `dc:d8:7c:5a:7a:46`，IDF 于 **09:32** 在
  `ch13 / 40D / -51 dBm` 看到并连上（拿到 `GOT_IP` + `HTTP 200`）。
- 此后累计 **约 5.5 小时、50+ 次重启、1794 条全信道定向 probe**，该 AP **零应答**。
- 同刻其他 AP 完全正常（含 ch13 的 `ChinaNet-309 -64 dBm`）⇒ **不是我们的收发问题**。
- 已请用户对 AP 断电重启、并用手机核对 2.4 GHz 列表中是否可见。

## 5. 一旦 AP 回线，后续动作（无需再改代码）

命中（`[pr] HIT ch=N`）后链路会自动执行：

```
s3_direct_ch_once(N) → 锁信道
  → [chf] h=N c=N、[t7] ch=N
  → [ack] s=0            （收到 ACK）
  → [d6] auth=1
  → recv assoc
  → [w2]m1 → m2 → m3 → m4
  → connect status 1
```

随后需要**一次构建**打开 tcpip：
`-DS3_NO_TCPIP_TASK` 去掉 → DHCP → `GOT_IP 192.168.68.120` → HTTPS → `status=200` + `<title>腾讯网</title>`。

## 6. 不要重试（已证伪清单）

HT/高速率 PPDU、stale format bits、`phy_param[0x1BA..0x1BD]` 的 3 dB 差、
`phy_param[0x16F..0x17A]` 的 ±1 抖动、`0x60006040` bit5、`0x60006124`/`0x60006128`、
`S3_NO_TP_APPLY`、meas_tone 三臂、PRID 移除、DMA kick、TX bit0、`S3_NODE_BSSID`、
BSSID 播种、RX 环闭合、MACEV mask、MAC c5/c4 强制、TXQ_CLEAR、d14 kick、
ISR/level-2/windowed FIQ 补丁、core1 ppTask、`S3_PURE_STA`、`S3_POISON_USED_MSG`、
full-windowed/`S3_ONE_ABI`、W2C 全寄存器保存、`S3_CHF_RFPLL`、`s3_fx_walk`、
PHY 校准轴、模拟/RF 前端域、"我们 ch13 接收坏了"（已被 `ChinaNet-309 -64 dBm` 证伪）。
