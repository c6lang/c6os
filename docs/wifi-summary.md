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

## 三、修好的真 Bug 清单（10 个）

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
| 9 | **`WOsQueue` 结构比内核 `OsQueue` 少 4 字节**（c6 内核 40B / C 端口 36B） | 队列 `magic` 错位 ⇒ 内核拒绝收发，ppTask 一条消息都收不到 |
| 10 | 端口用 `S3_ADVANCE_NOYIELD`（明确不让出），主任务从不阻塞 | ppTask 永远 `st=1 wo=0`（READY 但从不被调度） |
| 11 | `SYSCON_WIFI_RST_EN` 被清成 0（IDF 运行时是 `0x3e08`） | MAC 子模块状态与 IDF 不一致 |

**同时推翻了 5 个错误结论**（都是早前自己下的）：

- "硬件 MAC 与库不一致" → 库的帧本来就用 `...:c4`，改成 `c5` 反而帮倒忙，已回退
- "`scan_get_ap_num=0` 说明库扫不到 AP" → 那个 `num` 从未被赋值，真值是 **782**
- "MAC 从未发射" → `hal_mac_tx_set_ppdu` 是**无条件**调用的，且寄存器确实被写
- "TXQ 使能位从来没置过" → `0x60033D08` 是写即触发的命令寄存器，读回本来就是 0
- "`wdev_bank` 上下文可能是空的" → 方向搞反了，是从硬件**存**出来，不是取进去

---

## 四、根因（第 113 轮精确定位）

> **库的所有任务（WiFi 驱动任务、ppTask）都依赖"能让出 CPU 并安全切回"，
> 而 c6LOS 的 windowed ABI 在中断/深调用链上做上下文切换会破坏窗口寄存器
> （`retw` 用错 a0）。端口因此只能关掉抢占，改用"手动打点"绕开任务，
> 于是库的 TX 完成处理、连接状态机推进这两块永远缺失。**

**这不是一个寄存器或一个字段的问题，而是两个运行模型的根本不相容：**

| | IDF | c6LOS |
|---|---|---|
| 调度 | 抢占式 RTOS，任务随时可切 | 协作式，只有显式阻塞点能切 |
| ABI | windowed，切换前 spill 整圈 | 切换器做不了整圈 spill（`[sp-12]` 链维护不全） |
| 库的任务 | 正常跑 | 跑不起来 |

**关键证据（端口代码里早就记着的线索，本轮验证到底）：**

1. 把库任务优先级设成 2（高于主任务的 3）⇒ yield **真的切到 ppTask 了**，
   但 ppTask 进去就出不来（PC 停在 `wq_resolve+0x21`）。
2. `S3_KEEP_PPTASK`（兜住 ppTask 的野队列句柄）**从来没被编译过** ——
   打开后 ppTask 依然 `st=1 wo=0`（READY 但从不被调度）。
3. 唯一"安全"的让出方式 `S3_YIELD_ITER`（先验栈链再 `os_task_delay(1)`）
   一开就立刻失败（日志 952 → 276 行）—— 与"任何 yield 都会毁掉返回地址"
   的记载完全一致。

**✅ 第 115 轮的进展：这两件事**都已经做到了**：**

1. **整圈窗口 spill（`S3_BODY_SPILL`）首次启用并稳定** ——
   之前它因为 IRAM 零余量（差 100 字节）从没编译进去过，
   把 `s3_wifi_bringup()` 移到 flash 之后腾出空间。
2. **主任务第一次真的阻塞让出**（`S3_BLOCK_AFTER_SCAN`：扫描结束后
   每轮 `os_task_delay(1)`）⇒ **ppTask 从 `st=1 wo=0`（从不运行）
   变成 `st=4 wo=3fcc6f28`（真的被调度）**，
   调度计数 `switch/yield = 3597`（之前冻结在 2~3）。
3. **队列结构错位 4 字节的真 Bug 修好**（Bug #9）⇒ 队列第一次结构正确，
   `_queue_send=21 / _queue_recv=22` 都真的发生了。

**⇒ 根因里的"内核级问题"这一层已经被打开；剩下的缺口是
"库不往 ppTask 队列里投消息"（端口的手动直调绕过了它）。**

---

## 五、ppTask 六种组合的实测记录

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

## 六、下一步的五条路

| 选项 | 说明 | 代价 |
|---|---|---|
| **A. 修内核的上下文切换**（**推荐**） | 把 windowed ABI 的整圈 spill/restore 做对，让抢占式调度真正可用 —— 这是 §2236 定位到的根因 | 内核级工作，但一旦做成，库的两个任务就能正常跑 |
| **B. 加第二台设备做空口旁听** | 当前所有证据都来自同一颗芯片内部，天然无法区分"没发出去"和"发出去了但 AP 不认" | 需要额外硬件（一部手机/另一块 ESP32） |
| **C. 换一块同型号板子** | 排除"这块板的射频校准数据有问题" | 需要额外硬件 |
| **D. ppTask 独占驱动的架构级重写** | 给 ppTask 独立栈/上下文，撤掉全部手动驱动，按库原设计跑 | 工作量最大，且可能仍然不通 |
| **E. 接受当前限制** | 保留已完成的 ~180 节结论、8 个 bug 修复、6 份 IDF 对照证据 | — |

**建议**：先做 **A** —— 它是根因，且一旦修好，WiFi 端口现有的全部代码
（13 项已验证环节）都能直接受益，不需要重写。若 A 难度过大，
再做 **B**（外部旁听）来判定射频侧，或直接 **E** 收尾。

---

## 七、当前构建状态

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
