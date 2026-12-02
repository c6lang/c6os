# c6LOS vs IDF：ch6 全量 PHY/MAC 状态 diff（§4391）

**目的**：c6LOS 的单播帧全部 `PMD[15:12]=5`（AckTimeout），而**同一块板、同一份
WiFi 库**、同一 AP 上 IDF 参考固件能连上并 `got ip:192.168.68.120`。为找出
"初始化状态"层面的差异，在同一 AP、同一信道（ch6）下，对两边同时做了
**运行态全量寄存器采样**并逐地址 diff。

## 采样有效性

| 项 | c6LOS | IDF |
|---|---|---|
| 采样时刻 | `s3_abc_run` 循环回边硬件断点 `0x4201B4DE`（第 0 帧 AUTH 已发、`[ack] s=5` 已出） | 关联后 0.6 s（`got ip` 之后） |
| pc | `0x4201B4DE s3_abc_run` ✅ app | `0x4037B002 esp_cpu_wait_for_intr` ✅ app IRAM |
| 信道证据 | `s_d6_ch=6`、`phy_param[0x1F2]=06`、`[ab3] ch=6 f=2437` | `connected with weforpay.com, aid = 1, channel 6, 40U, bssid = dc:d8:7c:5a:7a:46` |
| 停顿 | 0.092 s（592/592 words，6–11 ms/块） | 0.11 s（592/592 words） |
| `phy_param` | 符号 `0x3FCBAC68`（size `0x2E4`） | 符号 `0x3FC97E94`，同偏移比较 |

> ⚠️ JTAG 单次 halt **>2 s 会触发看门狗复位**，之后读到的是复位默认值
> （PHY 全 0）。只有 <0.5 s 的短停小块读可作为证据。

## 结构性差异（"只有 IDF 置位、我们整字段为 0"——头号嫌疑）

| 地址 | IDF | c6LOS | 说明 |
|---|---|---|---|
| `0x600061C0` | `00005555` | `00000000` | 16 个交替位整字段缺失 |
| `0x60006124` | `00004000` | `00000000` | bit14 仅 IDF 置位 |
| `0x60006128` | `00400000` | `00000000` | bit22 仅 IDF 置位 |
| `0x6002600C` | `10000006` | `10000002` | bit2（前端使能候选） |

以上四项是唯一符合"漏调某一步 PHY/前端初始化"画像的差异。

## 其它结构性差异（可能是 40 MHz 模式相关，待区分）

| 地址 | IDF | c6LOS |
|---|---|---|
| `0x600060C0` | `BF0F8413` | `B0F78413`（`0x0FF80000` 整字段） |
| `0x600060CC` | `EF0F67C4` | `F6EF67C3` |
| `0x60006100` / `0x6104` | `02D20404` / `5FFE8004` | `02C00404` / `5FFF400C` |
| `0x60006114` / `0x611C` / `0x6120` | `0082D000` / `04A24CFF` / `03BA0A00` | `00805800` / `00B24F01` / `03C1FC00` |
| `0x6000607C` | `FF7F1F1D` | `FF7F1EFE` |

`phy_param`：

| off | IDF | c6LOS | 判读 |
|---|---|---|---|
| `0x098` | `64` | `50` | 我们显式 20 dBm 上限，IDF 默认 25 dBm（已测，非主因） |
| `0x1F2` | `08` | `06` | 库的当前信道：IDF **40U 中心 ch8**，我们 20 MHz ch6 |
| `0x1F3` / `0x1F4` | `01` / `02` | `00` / `00` | 带宽/offset 状态位 |
| `0x1E4–0x1EA`、`0x1ED–0x1F1` | `6b…77 6b` / `77×5` | `77×7` / `57 77 57 57 57` | 整段重复字节表不同，模式相关标定 |
| `0x14C`/`0x150`/`0x162`/`0x180`/`0x188`/`0x1C4`/`0x1B6` | `78`/`bb`/`f8`/`78`/`01`/`00`/`ef` | `b7`/`7c`/`b9`/`b8`/`f6`/`fa`/`f8` | 大跳变，疑似 20 vs 40 MHz 标定分支 |
| `0x2A7`/`0x2AA`/`0x2D7`/`0x2D8` | `01`/`bb`/`13`/`22` | `00`/`c2`/`05`/`33` | 待追写者 |

## 已结案剔除（避免重复怀疑）

- **两侧相同**：`0x600061E4 = 0x13C`、`0x60006040 = 0x20000020`、
  `0x6001C130 = 0x2A00`。
- **随采样/温度漂移，非固定差**：`phy_param[0x1BA..0x1BD]`（本次我们
  `00 00 00 fc`、IDF `ff ff ff fb`，与早前记录正好互换）、
  `phy_param[0x16F..0x17A]`（±1）。**别再拿这两个当"3 dB 差"的证据。**
- **±1–3 LSB 标定抖动区**：`0x0BE`、`0x0D8–0x0DE`、`0x128–0x14A`、
  `0x15D–0x168`、`0x172–0x17A`、`0x184–0x186`、`0x1AB–0x1C7`、`0x210–0x29F`、
  `0x60006014–0x60006030`。

## MAC 区

`0x60033000–0x60033200` 有 21/128 不同，但**基本是关联态差异**：
`0x33000/4` 是 AP BSSID 寄存器（IDF 已关联 `dc:d8:7c:5a:7a:46`，我们是自家 MAC）、
`0x33080` 的 `…C` 位、队列指针、`0x330B8–0x330D4` 8 words 单侧非零。
**不应按 init 差处理。**

## P0 反汇编结论：四个地址的写者（§4392）

方法：`ar x libphy_win.a`（22 个 `.o`）+ `xtensa-esp32s3-elf-objdump -dr`；
先按 4 字节字面量扫四个绝对地址，再做一遍**寄存器→字面量数据流**
（`l32r aN,<字面量>` 建映射，遇 `s32i aM,aN,off` 就解出 `值+off`），
覆盖 `0x60000000–0x6002FFFF`：共解析出 377 条绝对 MMIO 写、139 个不同目标。

| 地址 | 写者函数 | 写点 | 写入值来源 |
|---|---|---|---|
| `0x600061C0` | `phy_init.o:rom_phy_xpd_rf` | `.iram1+0x1c`，写在 `+0x7c..+0x93` | **常量**：`v = (v & 0xffff0000) \| 0x5555`（掩码/值都在函数前的字面量池 `.iram1+0x10/+0x14/+0x18`） |
| `0x60006124` | **无（全库零写者）** | — | 22 个 `.o` 里没有任何 MMIO 写命中 ⇒ ROM 代码写，或**本身是状态位** |
| `0x60006128` | **无（全库零写者）** | — | 同上 |
| `0x6002600C` bit2 | `phy_feature.o:phy_11p_set` | `.text.phy_11p_set+0x43..+0x59` | **字段**：`(v & 0xffffffe3) \| (n<<2)` ⇒ bit2 属于 **[4:2] 三位字段**，不是独立使能位 |

`0x6002600C` 全库只有三个写者：`phy_wifi_enable_set`（`movi 2` → **只动
bit1**，置/清 BB 使能）、`rom_phy_xpd_rf`（`movi -3` → 清 bit1）、
`phy_11p_set`（[4:2] 字段）。`0x60006040` 的写者与 §4382 结论一致
（`start/stop_tx_tone`、`pwdet_tone_start`、`txiq_get_mis_pwr`、`rfcal_pwrctrl`）。

**块内基址扫描**（BB 区 `0x60006100–0x60006140`）：库内出现过的基址字面量只有
`0x60006100`（`rom_bt_filter_reg`，只用 `+0`）、`0x60006104`、`0x6000610c`
（`phy_close_pa`/`ram_pbus_force_mode`）、`0x60006110`
（`set_adc_rand`/`ram_phy_wakeup_init`/`rf_init`/`force_txrx_off`/`set_rx_gain_param`）、
`0x60006140`/`0x60006144`（`ram_iq_est_enable`）、`0x60006180..0x600061bc`
（`rom_write_txrate_power_offset` 的 16 个速率-功率偏移）。
⇒ **`0x60006114–0x6000613C` 整段在库内没有任何写者**。

**风险判读（决定了补位顺序）**：
`rom_phy_xpd_rf` 是**关 RF**路径 —— 同一个函数先 `0x6002600C &= ~2`（关 BB 使能）、
再清 `0x60008034` 的 `0xD8000000` 字段、然后才写 `0x600061C0 |= 0x5555`；
IDF 里它只被 `phy_close_rf()` 调用（`components/esp_phy/src/phy_init.c:427`
是 `esp_phy_disable`、`:976` 是 deep-sleep 钩子）。所以 IDF 参考固件里的
`0x5555` 属于**"RF 已被关过一次"的残留态**，不是"初始化漏调"——
直接补 `0x5555` 有把 RX 一起关掉的风险，必须**逐级补 + 每级验 RX**。

## P1 逐项补位实测（§4392，1 次烧板，逐级升级）

为了把 4 项压进 1 次烧板，端口按 **AUTH 条数每 4 条抬一级**（`[bit]` 行，
`port/s3/wifi_glue.c` 的 `s3_p2_mmio`）：lv0=只补既有 P2 两位、lv1=+`0x600061C0`、
lv2=+`0x60006124`、lv3=+`0x60006128`。OR 只增不减 ⇒ 级别单调，第 13 条 AUTH
之后**四项永久全补**。RX 判据用端口自己的 beacon 计数（`s_cs_h[6]`，与 `[pin]`
同源，只读）。

| lv | 新补的位 | `0x600061C0` 回读 | `0x60006124` | `0x60006128` | `0x6002600C` | AUTH | `[ack] s` | RX `bcn` |
|---|---|---|---|---|---|---|---|---|
| 0 | — | `00000000` | `0` | `0` | `10000002→10000006` | 4 | 5,5,5,5 | 3→4 |
| 1 | `0x600061C0 \|= 0x5555` | **`00005555`（粘住）** | `0` | `0` | `10000006` | 4 | 5,5,5,5 | 4 |
| 2 | `0x60006124 \|= 0x4000` | `00005555` | **`0`（写不进）** | `0` | `10000006` | 4 | 5,5,5,5 | 265→272 |
| 3 | `0x60006128 \|= 0x400000` | `00005555` | `0` | **`0`（写不进）** | `10000006` | 4 | 5,5,5,5 | 272 |

后续 5 轮守候窗口 `[pin] ch=6 bcn=13 / 6 / 15`（都 >0）⇒ 补位之后 **RX 没有退化**；
16/16 条 AUTH 全是 `s=5`（AckTimeout），**没有出现过一次 `s=0`**，`auth=0`、
无 TRAP、无断言。

结论：
1. **`0x6002600C` bit2 已与 IDF 对齐**（`10000002 → 10000006`），且它是唯一缺的位
   （P2 那两位本来就对）。这一项**结案**，与 ACK 无关。
2. **`0x60006124` / `0x60006128` 是硬件状态位，不是可配置位**：写进去立刻读回 0
   （同一块里的 `0x600061C0` 写进去就粘住，所以不是总线/时钟问题）。
   ⇒ 上一轮 diff 里这两处"IDF 有、我们 0"是**症状**，补它是白补。
3. **`0x600061C0 = 0x5555` 可以补、无害、但没用**：它在 IDF 里由关 RF 路径
   （`rom_phy_xpd_rf`）留下，补上后 `s` 仍是 5。保留成本为零（RK 不动），
   但不要再指望它。

## P2 其它结构性差异：写者归属 + 下一轮优先级

对文档上半部分列出的 8 个"其它差异"地址做同一套写者分析（结果见上节的
377 条绝对写表），可以干净地分成两类：

**A 类 —— 库内有写者（可写配置/标定结果），差异来自"同一段代码跑出了不同结果"**

| 地址 | 写者 | 字段 | XOR(IDF,我们) | 判读 |
|---|---|---|---|---|
| `0x60006104` | `phy_pbus.o:ram_pbus_force_mode` | bit0（force pbus） | `0x00012008` | 差异位**不在**写者掩码里（写者只动 bit0/f7ffffff 组）⇒ 其余位来自 ROM/标定 |
| `0x600060CC` | `phy_pbus.o:set_pbus_mem`（`loop` 写 5 个 pbus 寄存器组，掩码 `0xfffc00ff`/`0xfffcffff`） | pbus 字段 | `0x19E00007` | **差得最大**（含 bit0）⇒ 库最后一次标定留下的 pbus 状态不同 |
| `0x6000607C` | `phy_reg.o:txiq_set_reg`（[4:0]、[10:5]）、`rxiq_set_reg`、`phy_analog_cal.o:phy_analog_delay_cal` | IQ 相位/幅度系数 | `0x00000133` | **标定结果抖动**，不是缺配置 |

**B 类 —— 全库零写者（`0x60006114–0x6000613C` 整段都没有任何 MMIO 写），只能由 ROM 写**

`0x600060C0`（XOR `0x0FF80000`）、`0x60006100`（写者 `rom_bt_filter_reg` 只碰 bit22–25，
而差异是 bit17/20 ⇒ 也不是它）、`0x60006114`、`0x6000611C`、`0x60006120`、
`0x60006124`、`0x60006128`。

B 类同段、同刻、同库却整块不同，最合理解释是 **ROM 的 BB 初始化走了另一条分支**，
而 IDF 与端口唯一已知的模式差就是 **40U（`phy_param[0x1F2]=08`、`0x1F3/0x1F4=01/02`）
vs 我们 20 MHz ch6（`06/00/00`）** —— 端口全程只调了 `phy_set_freq()`，
**从未设置过带宽**（`grep phy_set_bandwidth` 在 `port/s3` 下零命中）。

**下一轮优先级**

1. **P0｜带宽模式对照（1 次烧板）**：让链路按 IDF 的方式起来
   （`phy_set_bandwidth(40)` 或 `esp_wifi_set_channel`+`esp_wifi_set_bandwidth(HT40)`，
   目标 `phy_param[0x1F2]=08`），同刻重采这 592 words。
   - B 类那 7 个地址自动变成 IDF 的值 ⇒ **全部结案为 40U 差异**，ACK 问题在别处；
   - 仍不同 ⇒ ROM 的 BB init 真缺一步，去查 `register_chipv7_phy` 的
     `phy_init_data`/`phy_param` 预置（`port/s3/phy_init_data.c`）。
2. **P1｜`0x600060CC` + `0x60006104`（pbus 组）**：差得最大且含 bit0。
   查 `set_pbus_mem`/`ram_pbus_force_mode` 在端口里是否在**别的时机**被调
   （标定窗口被提前/推后），而不是值本身缺失。
3. **P2｜`0x6000607C`（IQ 标定）**：`0x133` 量级 = 标定抖动，等 P0/P1 排除后再管。
4. **P3｜`phy_param` 的 `0x14C/0x150/0x162/0x180/0x188/0x1C4/0x1B6` 与
   `0x2A7/0x2AA/0x2D7/0x2D8`**：库自己的参数/标定区，20 vs 40 MHz 分支 +
   efuse/温度都会改它；只有 P0 的对照做完且仍不同时才值得追写者。
5. **不要再做**：把 `0x60006124 bit14`、`0x60006128 bit22` 当配置补（已实证不可写）。

## 下一步

1. ~~反汇编 `libphy_win.a` 找四个地址的写者~~ → 见上（本轮已完成）。
   `phy_11p_set` 是唯一能解释 `0x6002600C` bit2 的库内写者，下一轮若 bit2
   仍缺，应改为**调 `phy_11p_set` 而不是 OR 位**，并对比 IDF 的 `[4:2]` 到底
   是 1（bit2）还是 5（bit2+bit4）。
2. 逐项补位后单变量复测，判据 `[ack] s=0` → `[d6] auth=1`；
   每次补位后必须验证 RX 未退化（`[pin] bcn` 计数）。
3. 若要排除 40U 影响，需让 IDF 跑 20 MHz 对照（当前 IDF venv 坏了，
   `idf.py` 无法重建，需先修环境）。

---

# 第三轮：校准轴结案 + 40U 公开 API 空操作（2026-12-03 00:0x）

> 本轮用掉 3 次烧板（上限 4）：`-DS3_CAL_TWICE`、`-DS3_PHY_CAL_MODE=1`、
> `-DS3_BW40`。三次都跑在同一套 §4390 A/B/C 三臂对照上，
> 判据始终是 `[ack] s=0`（且 `st!=0`）。**三次全为 s=5。**

## §4400 P0｜"有效校准 + 真发射"第一次真正同时成立 —— 校准轴结案

构造：`/tmp/build-cal2.sh` = 默认构建 + `-DS3_CAL_TWICE`（FULL 标定 →
`register_chipv7_phy(...,0)` 再验一次 PARTIAL），并在 PARTIAL 返回后
dump `phy_param[0x16F..0x17A]`（`port/s3/win_island.c` 里 `s3_cal_dump()`）。
md5 `8129ab2e87d606e3e81d15f797399dfc`，capture `/tmp/cap-cal2.txt`（420 s）。

```
[cal] ver=2c7 FULL rc=1 w0=2c7 w1=eca28dcc w2=c499 w3=0 w8=57776b5f w16=0 w20=2f0037
[phy] CAL-TWICE FULL rc=1 PARTIAL rc=0
[cal2] p=21f7050f 2c4a0917 09130f22 ch=0b bw=00 i4=00
[tp] 0f05f7 ch=6 p=50 g=fdfafdfd f9fdf9fd tb=fa6b
[ab3] ch=6 f=2437
```

- `FULL rc=1` 的系数 `w0/w1/w2/w3/w8/w20` 与本仓库
  `port/s3/phy_cal_idf.c`（IDF 参考固件写进 NVS 的那份）在 **offset 0/4/8/12/32/64/80
  逐字节相同** ⇒ 我们自己的 FULL 标定结果 = IDF 的结果。
- 用这份数据再验 **PARTIAL rc=0** ⇒ `phy_rfcal_data_check` 判定为**有效标定数据**。
  这是 sub-151 之后第一次在"TX 路径已修好"的构型上拿到 rc=0。
- `phy_param[0x16F..0x171] = 0f 05 f7`，与 rc=1 构建的 `0f 05 f8`
  / IDF 的 `0F 05 F7` 同一族（±1 属文档已声明的抖动区，**不能当 3 dB 证据**）。
  `[tp]` 里的 `g=` 也只差 ±1。
- 发射确实是真发射：`[pp] f=1 r=0 ln=34 ht=0 rc=0 dur=314`，
  A/B 两臂给出真实 ACK 超时窗口（`[ack] m=0/m=1 … s=5 im=… us=1…1289`）。
- 结果：18 帧 A/B/C 交错，A/B 全 `s=5`，C 路 `rc=258`（`esp_wifi_80211_tx`
  忙/缓存，`st=0`）⇒ **一个 ACK 都没有**。

**顺带纠正一条旧认识**：默认构建里 `register_chipv7_phy` 返回 1 之后，
`phy_wakeup_init` 的 rc==1 重试分支会再调一次 `register_chipv7_phy`，而那时
`phy_param[0xE5] != 0`（已标定过）⇒ 第二次返回 0。真板日志里那条
`[phy] phy_wakeup_init（已校准，跳过重复标定）` 就是它。
**所以"有效校准 + 真发射"其实早就同时在跑了**，本轮只是把它显式化，
并额外证明了标定系数与 IDF NVS 数据逐字节一致。

⇒ **校准/PA bias 不再是变量**（任务书 P0 的假设被排除）。

## §4401 P1｜CAL_MODE 0/1/2/3：反汇编证明只剩 1 有意义

反汇编 `register_chipv7_phy` @ `0x4205a094`（`build/wifi/c6os.elf`）：

```
a4 = cal_mode & 0xff                       ; 入参 a4
a6 = phy_rfcal_data_check(1, cal, init, ver)   ; !=0 ⇒ 传进来的 cal 无效
if (a4 == 1) a4 = (a6 != 0) ? 2 : 1         ; 只有 1 会被改
if (a4 != 1 && a6 == 0) { phy_rfcal_data_check_value(...); flag = 0; }
else if (a4 == 1)       { rf_cal_data_recovery(cal); phy_param[0x120] &= ~0x00010220; }
; rf_init / bb_init / get_temp_init 之后：
if (phy_param[0xE5] == 0 && a4 != 1) {
    ... if (a6 == 0) phy_rfcal_data_check_value(...);
    rf_cal_data_backup(cal); phy_rfcal_data_check(0, cal, init, ver);
}
return a6
```

| mode | cal 无效(rc=1) | cal 有效(rc=0) |
|---|---|---|
| 0 | 同 2：跳过 check_value → 照常标定 → 返回 **1** | 同 2：check_value → 标定 → 返回 **0** |
| 2/3 | 跳过 check_value → 标定 → 返回 **1** | check_value → 标定 → 返回 **0** |
| 1 | 被改成 2 ⇒ **与 2 完全相同** | `rf_cal_data_recovery` + 清 bit，**跳过标定** → 返回 0 |

- **0 / 2 / 3 语义完全等价**（`a4 != 1` 是同一条分支），P1 清单里的
  (1) `S3_PHY_CAL_MODE=0` 与 (3) `CAL_TWICE + MODE=3` **不需要各烧一次板**。
- 唯一有区别的是 mode=1：cal 有效时**不重标**、直接用 cal 系数恢复。
  真板实测（`/tmp/build-cal-m1.sh`，md5 `27adf9652f9766b97cfc5963aba8d2a9`，
  capture `/tmp/cap-m1.txt` 300 s）：
  `[phy] register_chipv7_phy rc=1` → `[phy] phy_wakeup_init（已校准，跳过重复标定）`，
  24 条 `[ack]` 里 A/B 全 `s=5`，6 条 `s=0` 全是 C 路 `st=0` 的假零。
- ⇒ **校准模式整条轴结案**：四种模式都不会改变 ACK 结果。

## §4410 P2｜`esp_wifi_set_bandwidth(STA,HT40)` 在端口环境里是**空操作**

构造：默认构建 + `-DS3_BW40`（`port/s3/wifi_glue.c` §4410）。
在 `s3_abc_run` 把信道钉到 ch6/2437 之后，调
**库自己的公开 API** `esp_wifi_set_bandwidth(0 /*STA*/, 2 /*HT40*/)`，
泵 200 ms 让 `wifi_set_bw_process` 那条 ioctl 消息跑完，前后各打一行
`phy_param[0x1F2..0x1F4]` + 8 个 B 类寄存器。
md5 `5a7daf339b07c9daaa3cc4338c262dca`，capture `/tmp/cap-bw40.txt`（300 s）。

```
[bw] t=0 i2=06 i3=00 i4=00 md=0
[bw] t=1 i2=06 i3=00 i4=00 md=0      ← rc=0，但一个字节都没写
[br] t=0 c0=b0f78413 cc=f70f67c4 s00=02c00404 s04=5fff400c
[br] t=0 s14=0081c000 s1c=03824f00 s20=03be1600 s7c=ff7f1f1e
[br] t=1 c0=bf087813 cc=f70f67c4 s00=02c00404 s04=5fff400c
[br] t=1 s14=0080d000 s1c=01a24f00 s20=03bdfe00 s7c=ff7f1f1e
```

- **`rc=0` 但 `phy_param[0x1F3]` 仍是 0** ⇒ 40U 没有落地。这与 §2498 的
  `esp_wifi_set_channel`（返回 0 也不写状态）是**同一个模式**：库里那套
  wifi 消息队列在端口环境下没被真正处理（或 handler 早退）。
- B 类寄存器里 `c0/s14/s1c/s20` 确实动了，但**因为带宽没变**，
  这些漂移不能记在 40U 账上（20 MHz 跑同样的泵也会动，属 BB 动态跟踪）。
- 判据依旧 `s=5`；`[bw]` 与 `[ack]` 之间没有可用信号 ⇒ **40U 这条支线在
  "公开 API 空操作"这个前提下无法用一次烧板验证，需要先让消息队列真正跑起来**。

## §4411 本轮新旁证：AP 不回我们的任何东西，而同一块板 IDF 能连

- 端口自己的扫描 probe request 确实带我们的 MAC 发出去：
  `[t1] fc=0040 d=0000 a1=ffffffffffff a2=eca28dccc499 a3=ffffffffffff`。
- 整个抓包里 **probe response 回给我们的数量 = 0**（`[pr] tx=0 hit=0`，
  全文件搜不到 `da=eca28dccc499`）；而同信道上 promiscuous 能收到 100+ 条
  回给别人的 probe response（如 `da=c331117cacc4`）⇒ **AP 收到了别人的 probe
  request，但没回我们的**。
- 同一块板、同一时刻的 IDF 参考固件 capture（`/tmp/cap-idf-ch6.txt`）：
  ```
  wifi:mode : sta (cc:8d:a2:ec:99:c4)
  wifi:new:<6,1>, old:<1,0>, ap:<255,255>, sta:<6,1>, prof:1
  wifi:state: init -> auth (0xb0) ; auth -> assoc (0x0)      ← AUTH 有回应
  wifi:connected with weforpay.com, aid = 1, channel 6, 40U,
                 bssid = dc:d8:7c:5a:7a:46, rssi: -52
  sta ip: 192.168.68.120
  ```
  ⇒ AP 在线、信道/SSID/BSSID 都对、**这块板能连上**（IDF 第一次 assoc 也失败了一次，
  第二次成功，说明链路本身就不算稳）。
- 端口在 ch6 能听到 8~12 个 beacon / 多个 AP，但**从来没有**目标 BSSID 的 beacon；
  而同刻 IDF 在同信道看到它 -52 dBm。
- 结合 §4400/§4401（标定系数与 IDF 逐字节相同、四种模式都一样）与
  §4390（提交路径逐字节等价、A/B/C 三路一致），剩下的差异已经不在
  "数字配置 + 标定系数"这一层：
  **我们的发射在空口上不被 AP 接收，且我们收不到目标 AP 的 beacon**。
  下一轮应转向**模拟/RF 前端与板级 RF 通路**（外部 PA/LNA 使能、天线开关、
  `regi2c` 之外的 RF 寄存器），而不是继续在数字寄存器/标定上找。

**下一轮优先级（更新）**

1. **P0｜RF 前端通路**：查这块板有没有外部 PA/LNA 使能脚（IDF 参考固件是
   原版 `wifi_station` 示例，若连它都没配 GPIO，则问题在芯片内部 RF 配置）；
   对照 IDF 运行态把 `s3_regi2c_snap` 覆盖不到的 RF 寄存器（0x6000C000 段）
   全量 diff 一次。
2. **P1｜让库的 wifi 消息队列真正跑起来**：`esp_wifi_set_bandwidth` /
   `esp_wifi_set_channel` 返回 0 却不写状态，说明 `wifi_set_bw_process` /
   `wifi_set_channel_process` 那条路径没走通；这是端口结构问题，
   修好后 40U 对照才有意义（也顺带解释 §2498）。
3. **P2｜目标 AP beacon 收不到**：在 ch6 长驻（≥10 s）只收不发，
   统计 `addr3 == dc:d8:7c:5a:7a:46` 的帧数；若为 0 而其他 AP 正常，
   查该 AP 的 beacon 速率/HT 操作 IE 是否触发我们 RX 的静默丢弃。
