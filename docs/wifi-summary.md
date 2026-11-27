# c6LOS × ESP32-S3 WiFi 移植：现状总结

> 目标：在 c6LOS 上完成 WiFi 关联并抓取 `https://www.qq.com`。
> 状态：**未达成**。本文档是 112+ 轮排查的结论汇总。
> 详细的逐轮证据见 `docs/wifi-plan.md`（约 180 节）与 `docs/evidence/`。

---

## 一、已经证明「能跑通」的基准

IDF 官方参考固件（`tools/ref/idf_https`）烧在同一块板子上**完整跑通**：

```
wifi:connected with weforpay.com, aid = 1, channel 6, bssid = dc:d8:7c:5a:7a:46
GOT_IP 192.168.68.120 gw 192.168.68.1
[https] GET https://www.qq.com ... status=200 content_len=137184
[https] OK body=1024 bytes
```

日志存档：`docs/evidence/idf-https-ok.log`

**⇒ 硬件、热点、证书、网络全部正常，目标可达。**

---

## 二、c6LOS 侧已经做到什么

**软件发射链的每一环都已逐寄存器验证通过：**

| 环节 | 状态 | 证据 |
|---|---|---|
| STA profile (`s_wifi_nvs`) | ✓ | SSID=`weforpay.com`、BSSID=`dc:d8:7c:5a:7a:46`、ch=6、WPA2 |
| BSS 链表记录 | ✓ | BSSID/信道/RSSI(-56)/加密方式全对 |
| AUTH 帧内容 | ✓ | `b0 00 00 00 \| DA=目标AP \| SA=cc:8d:a2:ec:99:c4 \| BSSID=目标AP` |
| 硬件 MAC 地址 | ✓ | `0x60033000=0xeca28dcc`、`0x60033004=0x0000c499` |
| `ppTxPkt` 入队 | ✓ | 3 次全部走成功路径 |
| AC 队列排空 | ✓ | 每轮执行（100/100），4 帧交给 `lmacTxFrame` |
| `lmacTxFrame → lmacSetTxFrame` | ✓ | 尾部**无条件**调 `hal_mac_tx_set_ppdu` |
| `hal_mac_tx_set_ppdu` | ✓ | plcp0/1/2、duration、htsig、txop_q、pti 全部执行 |
| PLCP/TXOP 寄存器 | ✓ | `0x60033d08` 被写、`0x60034314=0x00400020` |
| `hal_mac_txq_enable`（触发） | ✓ | 有效（写即触发型寄存器，读回本来就是 0） |
| `ic_mac_init` / PHY 校准 | ✓ | `register_chipv7_phy rc=0`、`g_ic+0x246=2` |
| CPU 中断路由 | ✓ | WiFi MAC(源0) → CPU int 0，`intenable` bit0 已开 |
| 端口 level-1 处理器 | ✓ | `irq.S:434 _vec_level1` 完整实现，跑过 5~7 次 |

**但空口侧全都不对：**

- MAC 事件寄存器 `0x60033C3C`：100 次采样**恒 0**
- 单播 RX：**从未收到**（8KB 扫描、混杂模式都试过）
- `m f auth` = 2、`m f assoc` = 0、`GOT_IP` = 0

---

## 三、修好的真 Bug 清单（8 个）

| # | Bug | 后果 |
|---|---|---|
| 1 | `sta_recv_mgmt` 用硬编码地址 `0x4204DEBC`（已漂成别的函数中间） | 收到的帧一直喂错函数 |
| 2 | AC 排空被 `if (eb != 0)` 挡住（128 次里 111 次被跳过） | 帧从未交给 MAC |
| 3 | 排空时 AC 状态非法 → 撞库的 `j self` 断言 | 直接死机自旋 |
| 4 | `scannum` 地址写错 **0x74 字节**（`0x3fcd5B06` vs 真值 `0x3fcd5b7a`） | 库认为扫不到任何 AP |
| 5 | `s_wifi_nvs` profile 整块是 `0xFF`（擦除态） | 库不知道该连谁 |
| 6 | `s3_rx_scan_mgmt` 的 RX 扫描循环 `d` 不推进，只扫一个 512 字节缓冲区 | 漏掉 3.5 倍的帧 |
| 7 | `-DS3_PP_PUMP` 宏从未定义 | 驱动库 `ppTask` 的代码从未被编译 |
| 8 | `g_s3_diag[21]` 被两个功能占用（ppTask 入口被 RC 计数覆盖） | `s3_pp_task_pump` 拿到入口 `1`，永远空转 |

**同时推翻了 5 个错误结论**（都是早前自己下的）：

- "硬件 MAC 与库不一致" → 库的帧本来就用 `...:c4`，改成 `c5` 反而帮倒忙，已回退
- "`scan_get_ap_num=0` 说明库扫不到 AP" → 那个 `num` 从未被赋值，真值是 **782**
- "MAC 从未发射" → `hal_mac_tx_set_ppdu` 是**无条件**调用的，且寄存器确实被写
- "TXQ 使能位从来没置过" → `0x60033D08` 是写即触发的命令寄存器，读回本来就是 0
- "`wdev_bank` 上下文可能是空的" → 方向搞反了，是从硬件**存**出来，不是取进去

---

## 四、卡在哪：一个结构性矛盾

**库的 TX 完成信号（TX-done）只走 `ppTask` 的消息分派。
而端口为了绕开无抢占内核，在外面手动驱动同一套东西。**

实测**全部**组合：

| ppTask 泵 | 日志行数 | `m f auth` |
|---|---|---|
| 不泵（当前基线） | **952** | **2** |
| 12（扫描期间） | 908 | 0 |
| 8（扫描之后） | 636 | 0 |
| 1（极小预算） | 246 | 0 |
| 4（第一帧发出之后） | 246 | 0 |
| **完全交给 ppTask（撤掉所有手动驱动）** | 858 | 0（走到 `ap found` 就结束） |

**⇒ 泵 ppTask 就会吞掉/改写端口依赖的 connect 消息流；
不泵则 TX-done 永远不回来。
撤掉手动驱动后，库连"发认证"这一步都走不到。**

**这是两套驱动方式的根本冲突，不是增量调试能解决的。**

---

## 五、下一步的四条路

| 选项 | 说明 | 代价 |
|---|---|---|
| **A. 加第二台设备做空口旁听** | 当前所有证据都来自同一颗芯片内部，天然无法区分"没发出去"和"发出去了但 AP 不认" | 需要额外硬件（一部手机/另一块 ESP32） |
| **B. 换一块同型号板子** | 排除"这块板的射频校准数据有问题" | 需要额外硬件 |
| **C. ppTask 独占驱动的架构级重写** | 给 ppTask 独立栈/上下文，撤掉全部手动驱动，按库原设计跑 | 工作量最大，且可能仍然不通 |
| **D. 接受当前限制** | 保留已完成的 ~180 节结论、8 个 bug 修复、6 份 IDF 对照证据 | — |

**建议**：先做 **A**（成本最低、信息量最大）—— 它能一次性判定问题在
"发射端"还是"接收端"；若确认是发射端再去评估 C 的投入。

---

## 六、当前构建状态

```
构建：/tmp/build-extra.sh（77 个宏）
烧写：0x20000，规格 16MB / DIO / 80MHz
基线：952 行日志、单次启动、跑完 HTTPS demo、m f auth=2、m f assoc=0
```

**证据文件（`docs/evidence/`）：**

| 文件 | 内容 |
|---|---|
| `idf-https-ok.log` | IDF 参考固件成功联网 + 取到 qq.com 的完整日志 |
| `regs-idf-connected.txt` | IDF 已连接态的 MAC 寄存器区 |
| `regs-c6los.txt` | c6LOS 同区寄存器 |
| `regs-idf-txq.txt` | IDF 的 TXQ/PLCP 寄存器区 |
| `regs-idf-phy.txt` / `regs-c6los-phy.txt` | PHY 区（IDF 那份因 modem sleep 不可信，见 §2204） |
