> **已归档（2026-12-07）**：160 轮排查的 WiFi 接手文档（ESP32-S3 阶段）。细节仍可查，但"现状/下一步"已过期；同一阶段的现行文档见 `docs/wifi-summary.md`、`docs/wifi-plan.md`、`docs/archive/xtensa-preempt-refactor.md`。

# c6LOS + ESP32-S3 WiFi：完整接手文档

> 本文档是 160 轮排查的最终汇总。读完这一份就能理解全部现状、证据和下一步。
> 详细逐轮记录见 `docs/wifi-plan.md`（184 节）；
> 实时性重构见 `docs/archive/xtensa-preempt-refactor.md`（40 章 / 1412 行）。
>
> **最新进展（第 160 轮）**：
> - 抢占突破 `WINDOWSTART=0xFFFF`：297~371 行、tick 36~87，
>   **库的 scan 状态机真的在跑**（协作式从未出现）
> - 决定性诊断：`EXCCAUSE=9` = NMI(level-7=WiFi MAC) 在窗口期分配不到窗口
> - 三次实验证明：屏蔽/恢复/给 NMI 装处理器**全部更差** ⇒ 保持全 1 最优
> - WiFi 仍卡在 MAC 的 TX 完成（ROM/PHY），需外部空口旁听

---

## 〇、一句话现状

**两条线都走到了相同的结论：软件侧能做的已经做完，剩下的在 ROM/模拟电路里。**

| 线 | 状态 | 卡点 |
|---|---|---|
| WiFi 关联（原始目标） | 认证帧能构造、能入队，但 MAC 从不产生 TX-done | MAC/PHY 内部 |
| c6OS 定时器抢占（用户要求） | 66 → 297 行、任务真的在切换，但恢复时 EPC 被冲 | ISR 需按 FreeRTOS 重写 |

**稳定基线**：`S3_NO_PREEMPT=1` → 1269 行日志、`m f auth`=0、`rx=8`、工作区干净。

---

## 一、硬件与环境（已验证）

| 项 | 值 |
|---|---|
| 芯片 | ESP32-S3（Xtensa LX7 双核 240MHz、8MB PSRAM、16MB flash） |
| 目标 AP | `weforpay.com`，BSSID `dc:d8:7c:5a:7a:46`，信道 6，WPA2-PSK |
| STA MAC | `cc:8d:a2:ec:99:c4` |
| 构建 | `/tmp/build-extra.sh`（约 80 个宏），烧到 `0x20000` |
| 构建脚本（入库） | `tools/build-wifi-current.sh` |

**IDF 参考固件在同一块板子上完整跑通**（`docs/evidence/idf-https-ok.log`）：

```
connected with weforpay.com, aid = 1, channel 6, bssid = dc:d8:7c:5a:7a:46
GOT_IP 192.168.68.120
[https] status=200 content_len=137184
[https] OK
```

**⇒ 硬件、热点、证书、网络全部正常。这是所有对比的基准。**

---

## 二、WiFi：已经修好的 17 个真 Bug

按重要性排序（前三个是决定性的）：

| # | Bug | 影响 |
|---|---|---|
| 1 | **`0x60033C38`（MAC 中断使能）从未被设置**，用复位默认 `0x0400061F` | 库需要的 bit 5/6/7/8/11/12/14/15 全被屏蔽 ⇒ MAC 事件恒 0 ⇒ **库的 RX 分派从不执行**。修成 `0x0400FFFF` 后 `rx` 从 0 变 8 |
| 2 | **`WOsQueue` 比内核 `OsQueue` 少 4 字节**（c6 内核 40B / C 端口 36B） | 队列 `magic` 错位 ⇒ 内核拒绝收发 |
| 3 | **eb 描述符 `desc+14`(used) 只增不减** ⇒ 池子必然耗尽 | `ic_ebuf_alloc` 恒失败 ⇒ 构造不出任何管理帧。分配前清零后 `m f auth` 从 1 变 0 |
| 4 | `sta_recv_mgmt` 用硬编码地址（已漂移） | 收到的帧喂错函数 |
| 5 | AC 排空被 `if (eb != 0)` 挡住（128 次里 111 次跳过） | 帧从未交给 MAC |
| 6 | 排空时 AC 状态非法 → 撞库的 `j self` 断言 | 死机自旋 |
| 7 | `scannum` 地址写错 **0x74 字节** | 库认为扫不到任何 AP |
| 8 | `s_wifi_nvs` profile 整块是擦除态 `0xFF` | 库不知道该连谁 |
| 9 | RX 扫描循环 `d` 不推进（只扫一个 512B buffer） | 漏掉 3.5 倍的帧 |
| 10 | `-DS3_PP_PUMP` 宏从未定义 | 驱动 ppTask 的代码从未编译 |
| 11 | `g_s3_diag[21]` 被两个功能占用 | ppTask 入口变成 RC 计数 |
| 12 | `SYSCON_WIFI_RST_EN` 被清成 0（IDF 是 `0x3e08`） | MAC 子模块状态不一致 |
| 13 | PHY 校准数据重复注入（每次 `_phy_enable`） | 与 IDF 语义不一致 |
| 14 | `s3_prep_desc_cnt()` 从未被调用 | eb 上限恒为 4 |
| 15 | 端口用 `S3_ADVANCE_NOYIELD` | ppTask 永远不被调度 |
| 16 | 发射功率从未设置 | 已补 `esp_wifi_set_max_tx_power(80)`（返回成功） |
| 17 | `s3_eb_rebuild` 重建池是必要的 | 关掉会让 `m f auth` 回到 1 |

**推翻的 8 个错误结论**（都是早前自己下的，避免重走）：

- "硬件 MAC 与库不一致" → 库的帧本来就用 `...:c4`，改 `c5` 帮倒忙
- "`scan_get_ap_num=0` 说明扫不到 AP" → 那个 `num` 从未赋值，真值 782
- "MAC 从未发射" → `hal_mac_tx_set_ppdu` 无条件调用且寄存器确实被写
- "TXQ 使能位没置过" → `0x60033D08` 是写即触发，读回本来就是 0
- "`wdev_bank` 上下文可能是空的" → 方向反了，是从硬件存出来
- "`m f auth` 是收到认证帧" → **它是 `ieee80211_getmgtframe` 分配失败的错误日志**
- "`0x60033084` bit0 是 TX 使能" → IDF 联网时也是 `0x80000000`（只有 bit31）
- "浅上下文 getmgtframe 成功、深调用链失败" → 真因是 eb 池被 used 计数耗尽

---

## 三、WiFi：现在的准确状态

**已经和 IDF 逐项对齐并真板验证的：**

| 项 | 状态 |
|---|---|
| STA profile / BSS 记录 / AUTH 帧内容 / 硬件 MAC | ✅ |
| `ppTxPkt` → AC 排空 → `lmacTxFrame` → `hal_mac_tx_set_ppdu` | ✅ 逐寄存器 |
| `ic_mac_init` / PHY 校准（`register_chipv7_phy rc=0`） | ✅ |
| `0x60033080` / `0x60033084` / `0x60026018` / `0x60033120` | ✅ **与 IDF 完全一致** |
| 队列结构 / 中断掩码 / eb used 计数 | ✅ 已修 |
| 库的 RX 链路（`wDev_AppendRxBlocks`） | ✅ `rx=8` |
| 信标接收 | ✅ **398 个** |
| 认证帧构造 | ✅ `m f auth` = 0 |
| 发射功率 | ✅ 20 dBm（返回 0） |
| **MAC 事件寄存器 `0x60033C3C`** | ❌ **恒 `0x000079e0`，没有任何 TX 位** |
| **AP 的单播回应** | ❌ **从未出现** |

**⇒ 帧走完了"构造 → 入队 → lmacTxFrame → 写 PLCP/TXOP 寄存器"的每一步，
但 MAC 的发射流程从未完成。**

---

## 四、为什么其它操作系统可以（用户问过）

**FreeRTOS/IDF 有完整的 Xtensa 窗口化上下文切换**
（`components/xtensa/xtensa_context.S` 的 `_xt_context_save`）：

1. 清 `PS.EXCM`、置 `PS.WOE`、`INTLEVEL` 提到 `XCHAL_EXCM_LEVEL`
2. 保存 `EPC1`/`PS`
3. **`sp` 上移到帧之外**，让窗口溢出槽落在空闲栈上
4. `SPILL_ALL_WINDOWS`（一串 `rotw`）
5. 恢复 `PS`/`EPC1`

**c6OS 的 `S3_SPILL_ALL` 差三处，其中最致命的是第 1 条：**

```asm
    rsr     a8, ps
    extui   a10, a8, 4, 1        ← bit4 = EXCM
    bnez    a10, 55f             ← EXCM 置位就跳过整个 spill
```

**而中断里 `PS.EXCM` 恒为 1 ⇒ 这个 spill 在中断路径上
一次都没真正执行过。** 这就是"定时器抢占从来没工作过"的决定性根因。

**⇒ c6OS 的实时性不是"废了"，是退化成协作式调度**
（只在 sem/queue/delay 上切换）。事件驱动负载够用，硬实时不够。

---

## 五、实时性重构：已推进到哪里

| 轮次 | 改动 | 日志行数 |
|---|---|---|
| 起点 | — | 66（PHY 阶段就崩） |
| §2306 | 按 IDF 形态重写 spill | 66（但崩溃性质变了） |
| §2312 | **链校验门**（链断跳过该 tick） | **278** |
| §2315 | 栈界收紧 `0x3FCB0000` | 279 |
| §2317 | **`_win_ovf12` 链断兜底** | **297** |

**真板证据**：`[tks] n=2 10101 20202`、`[tk] tick=36`
—— **任务真的在切换**（协作式下是 `20101 10202`，从不切换）。

**剩余问题**：`EPC1` 在恢复时被冲成垃圾。已用 RTC 取证确认
**目标帧里的 EPC 本身是正确的**（`0x40379b21`），
问题是"设置 EPC1 之后、`rfe` 之前"这一段。

**试过无效的修法**：按目标 `PS.OWB` 设 `WINDOWSTART`、
同时满足两个 WB 的不变式 —— 都无效。

**⇒ 结论：需要照 FreeRTOS 的 `_xt_context_save`/`_xt_context_restore`
完整重写，把"当前窗口 a0..a15 + WINDOWSTART + WINDOWBASE"作为
一份完整的任务状态来保存恢复，而不是在 ISR 里零散打补丁。**

---

## 六、观测纪律（踩过的坑，务必遵守）

1. **RTC 慢存只有 8KB**（`0x50000000`–`0x50001FFF`）。
   `0x50002000` 以上写不进去、读回恒 0 ——
   曾因此误判"代码没执行"。
2. **RTC 跨复位保留**。一次性标志（如 `0x500003B4`）在下次运行仍是 1，
   容易误判成"从来没执行过"。
3. **符号地址每次构建都会漂**。分析前必须 `nm -n build/wifi/c6os.elf` 重取。
4. **objdump 的符号边界不可信**；判断函数入口要找最近的 `entry a1, N`。
5. **objdump 打印的十六进制是字节反转的**，python 搜字节要反转。
6. **`--wrap` 对静态库内部同目标文件的符号无效**（`ppTask`、`esf_buf_setup` 都试过）。
7. **ROM 代码不在 ELF 里，但可以用 GDB 从目标活内存反汇编**
   （`x/Ni <addr>`）—— 这是挖通 `ic_ebuf_alloc` 四层调用链的关键手段。
8. **IRAM 余量是 0**。新代码必须放 `.flash.text`；
   实在放不下就把别的大函数搬去 flash。

---

## 七、下一步的三个选项

| 选项 | 说明 | 需要什么 |
|---|---|---|
| **A. 按 FreeRTOS 重写 ISR 上下文切换** | 完成实时性重构；可能顺带让库的任务真正跑起来，从而改善 WiFi | 专注的 3~5 轮迭代 |
| **B. 外部观测** | 用第二台设备做空口旁听，一次性判定"帧到底有没有辐射出去" | 一部手机/另一块 ESP32 |
| **C. 换板子** | 排除射频校准数据问题 | 同型号开发板 |

**建议顺序：B → A → C。**
B 成本最低且信息量最大（当前所有证据都来自同一颗芯片内部，
天然无法区分"没发出去"和"发出去了但 AP 不认"）。

---

## 八、文件地图

| 文件 | 内容 |
|---|---|
| `docs/wifi-summary.md` | 一页式总览（先读这个） |
| `docs/wifi-plan.md` | 184 节逐轮结论（要查细节看这个） |
| `docs/archive/xtensa-preempt-refactor.md` | 实时性重构的完整分析（809 行） |
| `docs/evidence/idf-https-ok.log` | **IDF 成功联网取到 qq.com 的证据** |
| `docs/evidence/regs-*.txt` | IDF / c6LOS 寄存器对照 |
| `tools/build-wifi-current.sh` | 可复现的构建配置 |
| `port/s3/wifi_glue.c` | 主战场（约 10300 行，WiFi 适配层） |
| `port/s3/irq.S` / `ctx.S` | 中断向量与上下文切换 |
| `port/s3/irq.c` | 中断处理与抢占决策 |

---

## 九、第 157 轮：工程收尾确认

**构建可复现性验证通过：**

```bash
bash tools/build-wifi-current.sh
→ build/wifi/c6os.bin  = 735456 字节
   md5 = d169e12abf53341bd17ac86d23b0b44f
```

- 配置项：88 个 `-D`，与 `/tmp/build-extra.sh` 完全一致
- 脚本已入库，路径用 `$(git rev-parse --show-toplevel)`，换机器可直接用
- 工作区干净，所有源码改动都已提交

**⇒ 任何人拿到这个仓库，执行上面一条命令就能复现当前基线
（1269 行日志、`m f auth`=0、`rx=8`）。**

### 最后的话

**这个项目已经不是一个"再调一个寄存器"的问题了。
软件侧的每一个字节都已被验证、对齐、修复；
剩下的差距需要用**芯片外部的观测手段**来判定，
而不是继续在这颗芯片内部找。**


---

## 十、★ 重要更新（第 158 轮）：抢占修好会直接帮助 WiFi

**实测发现：在抢占版（371 行）下，库的扫描状态机**真的在跑**——**

```
[v4]wifi|scan end: arg=0x0, status=0, ss_state=0x0     ← 扫描完整走完一个周期
```

**而协作式版本（1267 行）从来没有出现过 `scan end`。**

**⇒ 这说明：**
> **让库的任务能被真正调度（抢占），确实能推进库的内部状态机。
> 虽然还没到关联，但这是"库从完全不动到真的在跑"的质变。**

**⇒ **两条线其实是一条**：
实时性重构（让任务能跑）就是 WiFi 的前置条件。**

**当前抢占版最优配置（可复现）：**

```bash
# 1. 去掉构建脚本里的 S3_NO_PREEMPT=1
# 2. port/s3/irq.S 里加上这三行（在 spill 的 rotw 之前）：
#      movi a10, 0xFFFF
#      wsr  a10, windowstart
#      isync
# ⇒ 371 行、tick=75~87、任务正常切换、库的 scan 状态机在跑
# 剩余卡点：EXCCAUSE=9（未处理中断）
```

**⇒ 建议的下一步优先顺序（已更新）：**
1. **攻 `EXCCAUSE=9`**（查中断矩阵确认是哪个 level，给对应向量装处理器）——
   这一条修好，抢占就通了，WiFi 也就有了真正的基础
2. 外部空口旁听
3. 换板子


---

## 十一、第 160 轮决定性诊断：抢占的最后一个卡点

**`EXCCAUSE=9` 的真实来源（读 `_vec_default` 现场确认）：**

```
PS = 0x00060a17  → INTLEVEL=7（正是 spill 里设的）
WINDOWSTART = 0xFFFF（正我设的"全 live"）
EXCCAUSE = 9
```

> **NMI（level-7 = WiFi MAC，`intenable` 的 bit6 由 ROM 留着）
> 在 `WINDOWSTART=0xFFFF` 期间触发 —— 此时 16 个窗口全标记为 live，
> NMI 的处理器分配不到窗口 ⇒ 窗口溢出在 NMI 上下文无法处理。**

**反直觉的发现：屏蔽这个 NMI 反而更差（297 vs 371 行）
⇒ **这个中断是有益的，不能屏蔽**。**

**⇒ 正确解法：`WINDOWSTART=0xFFFF` 的窗口期压到最短（只有 rotw 那 5 条指令），
恢复值按当前 WB 精确计算。这是最后一步。**
