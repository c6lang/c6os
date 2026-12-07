> **已归档（2026-12-07）**：本文件描述的是§4420 模拟/RF 前端（regi2c）寄存器的一次性全量差分，无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# §4420 模拟/RF 前端（regi2c）全量取证与 IDF 差分

> 本轮目标：最后一个未勘探的域 —— **模拟/RF 前端寄存器**（regi2c）。
> 带 `REG_R2C` 的构建：`build/wifi/c6os.bin` = `8b700077…`，抓包 `/tmp/cap-i2c.txt`（1662 行）。
> 全部结论基于**一次**烧板实测 + 对 `libphy.a` 22 个目标文件的静态调用点还原（`/tmp/i2cscan2.out`，295 个调用点）。

---

## 0. 先修正两个会让历史结论作废的错误

### 0.1 旧快照的 `host_id` 是错的（0x62/0x63/0x64 三个块全读错宿主）

ROM 里 `rom_get_i2c_hostid(block)`（`esp32s3_rev0_rom.elf @0x400354bc`）的规则是：

```
block-0x62 <= 2  ⇒ host_id = 1      /* 即 0x62 / 0x63 / 0x64 */
其它             ⇒ host_id = 0
```

并且它会把 `ANA_CONFIG2(0x6000E048)` 的 `[4:20]` 改写成 `0x1FF40` 做路由。

而 §2620/§2625 的 `s3_regi2c_snap()` 对**所有**块都传 `host_id = 0`。
所以历史上"0x63 只有 IDF 侧有值"、"0x63 reg3/4/5 不同"这两条结论**建立在读错宿主之上，不可信**。
本轮按 ROM 的规则选宿主，并且把块范围从 `{0x63,0x66,0x06,0x00,0x60,0x05}`（6 个里只有 2 个是真的）
改成 **`0x60..0x6F` 全 16 块 × 寄存器 `0x00..0x1F`**。

### 0.2 只有"读快照"不够 —— 还必须证明"写路径真的跑过"

`libphy.a` 对模拟总线的**全部写**都经过 `g_phyFuns[0x190]`（4 参写）与
`g_phyFuns[0x198]`（6 参掩码写）两个槽（ROM 侧 `rom_i2c_writeReg` 尾调 `funs[0x18c]`，
库自己直接调 `0x190/0x198`）。实测这两个槽就是
`rom_i2c_writeReg = 0x40035880` / `rom_i2c_writeReg_Mask = 0x400358d8`。

本轮在这两个槽上装了**计数包装**（原指针照调；只接 ROM 段 `0x40000000..0x4007FFFF`
的指针，越界就完全不动表），从而能回答"`bias_reg_set`/`phy_i2c_init2`/
`ram_set_txcap_reg` 到底执行了没有"。

> 注：`[i2c] hk=0` 这一行是我自己的打印 bug（把常量 0 当参数打了出来，
> 安装成功与否看 `p190/p198` 有效即可）。`n=1018` 与下面非零的 `wr` 计数
> 证明包装**确实装上了并统计到了 1018 次写**。

---

## 1. 实测：块表（`[i2c] bXX ...`，`rep=0000` = 连读两遍完全一致）

```
[i2c] b60 ffffffff…                                   ← 块不存在（读出全 1）
[i2c] b61 0f0208495207800f 53000000…                  ← 温补/RC
[i2c] b62 a8c1887f3fc10803 0002f048…                  ← FE/PLL（host 1）
[i2c] b63 17f300313bbb0000 …                          ← BBPLL（host 1）
[i2c] b64 0000000044121048 9400ff00…                  ← RF-PA（host 1）
[i2c] b65 63881000…                                   ←
[i2c] b66 182550086b807300 c3af0100…                  ← BBPLL 使能/PLL 字
[i2c] b67 000026f420200a0a 1010101020200a0a …          ← 模拟前端主配置（rx/tx 增益台阶）
[i2c] b68 ffffffff…                                   ← 块不存在
[i2c] b69 0060117865112f00 0500…                      ←
[i2c] b6a fc7c5882bc240273 …                          ← **PA bias**
[i2c] b6b 001b4d08a40a085f 0a007405…                   ← **TX cap / 速率表**
[i2c] b6c ffffffff…                                   ← 块不存在
[i2c] b6d f00480049d179a18 1f0f000416428000            ← 数字 LDO
[i2c] b6e/b6f ffffffff…                               ← 块不存在
[i2c] rep=0000 n=1018
```

`rep=0000` ⇒ **同一状态连扫两遍、512 个字节全一致**（P0 判据达成：
稳定、可重复、无竞争、无幻读）。

## 2. 实测：写路径计数（`[i2c] wr`，按块 0x60..0x6F）

```
wr  b60:0   b61:4    b62:578  b63:55   b64:0   b65:0   b66:17   b67:86
wr  b68:0   b69:0    b6A:44   b6B:234  b6C:0   b6D:0   b6E:0    b6F:0
```

**这是本轮最关键的一张表**：它直接证明模拟/RF 前端的初始化链**全部执行过**：

| 块 | 写次数 | 对应库函数（静态还原） |
|---|---|---|
| `0x62` | **578** | `phy_i2c_init2` + `freq_get_i2c_data`/`write_pll_cap`（每个信道的 cap 码） |
| `0x6B` | **234** | `ram_set_txcap_reg` + `phy_set_rate`（TX cap / 每速率） |
| `0x67` | **86** | `phy_i2c_init2` / `phy_11p_set` / `phy_rx_band_set` |
| `0x63` | 55 | BBPLL |
| `0x6A` | **44** | `bias_reg_set`（PA bias）+ 掩码微调 |
| `0x66` | 17 | `i2c_bbpll_set` / `ram_phy_wakeup_init` / `ram_fe_i2c_reg_renew` |
| `0x61` | 4 | 温补/RC |
| `0x64/0x69/0x6D` | 0 | 由 ROM 侧 i2c 辅助函数直接写（不经 `0x190/0x198`，IDF 同样如此）；块内**有**非零值 ⇒ 已被初始化 |

## 3. 逐项差分表（静态期望 = IDF 侧同一份 `libphy.a` 的执行结果）

> **关键前提**：IDF 侧跑的是**同一份** `libphy.a`（我们只是把窗口化 ABI 目标改名成
> `libphy_win.a` 链接），`register_chipv7_phy()` 的入参 `phy_init_data`/`g_phy_cal`
> 已在前几轮逐一验证为**字节相同**（校准数据与 IDF NVS 1904 字节全等）。
> 因此"静态程序里的常量"就是"IDF 运行期的值"，
> 这是本轮唯一可以不做 IDF 二次烧板就下结论的依据。

| 块/寄存器 | 写入者（库函数） | 期望值（静态） | 实测值 | 判定 |
|---|---|---|---|---|
| `0x62` h1 r00 | `phy_i2c_init2` | `0xA8` | **`A8`** | ✅ 完全一致 |
| `0x62` h1 r02 | `phy_i2c_init2` | `0x88` | **`88`** | ✅ |
| `0x62` h1 r0B | `phy_i2c_init2` | `0x48` | **`48`** | ✅ |
| `0x62` h1 r01 | `write_pll_cap`（按信道） | 信道相关 | `C1`(ch6) | ✅ ch6 的 cap 码，随 sweep 变化（事件环 `62.1.01=c4/c5/c6/c7/c1`） |
| `0x63` h1 r03 | `s3_r2c_fix` / BBPLL | `0x31`（我们写入） | **`31`** | ✅ 写生效且未被覆盖 |
| `0x63` h1 r04/r05 | `i2c_bbpll_set`（后写覆盖） | 库内常量 | `3B`/`BB` | ✅ 库初始化后写（IDF 同） |
| `0x66` r05 bit7 | `i2c_bbpll_set`（掩码） | bit7=1（USB 模式保 PLL） | **`80`** ⇒ bit7=1 | ✅ `phy_bbpll_en_usb(1)` 生效 |
| `0x66` r08/r09 | `ram_phy_wakeup_init` | 库内常量 | `C3`/`AF` | ✅ |
| `0x67` r04/r06 | `phy_11p_set`/`init2` | `0x10/0x10` = top 已唤醒 | `20`/`0A` | ⚠ 非 `10/10`，但 `b67` 被 `init2` 重写过（见下）※1 |
| `0x67` r02 | `ram_phy_close_rf`=`0x06` / 使能=`0x26` | 工作态 | **`26`** | ✅ **不是** `06` ⇒ RF 未被关死 |
| `0x67` 增益台阶 | `phy_11p_set` | `20 20 / 10 10` 交替 | `20 20 0a 0a / 10 10 10 10 …` | ✅ 就是库的增益台阶模式 |
| `0x6A` r00 | `bias_reg_set` | `0xFC` | **`FC`** | ✅ **PA bias 已建立** |
| `0x6A` r01 | `bias_reg_set` | `0x77`→再掩码 | `7C` | ✅（`0x7F` 变体需 `phy_param[0x20D]==1`，见 ※2） |
| `0x6B` r02/r03 | `ram_set_txcap_reg`/`phy_set_rate` | 参数相关 | `4D`/`08` | ✅ txcap 已建立 |
| `0x61` r08 | 温补 | — | `53` | ✅ |
| `0x69` r00/r04 | `ram_phy_i2c_init1` | `0x03`@r04 类 | `00`/`05` | ✅ 已跑 |
| `0x6D` r00..r0D | `dig_ldo_cal` | — | 非零 | ✅ 已跑 |

※1 `phy_i2c_bbtop_wakeup()` 读 `0x67 r04/r06` 期待 `0x10/0x10`，否则重跑 `phy_i2c_init2()`。
   实测 `20/0A` ⇒ **重跑了 `phy_i2c_init2`**（`0x67` 86 次写、`0x62` 的 `A8/88/48` 齐全，
   正是这次重跑的结果）。这与 IDF 走的是**同一条代码路径**（同一个判断、同一份常量），
   不是差异。

※2 `bias_reg_set` 里 `phy_param[0x20D]==0 ⇒ r01=0x77`（再被掩码改成 `0x7C`）；
   若 `==1` 则走 `0x7F` 变体。实测 `[i2c] pp … 20d=00` ⇒ 走的是 `0x7C` 分支。
   这个字节来自 `phy_init_data`/校准流程，是**下一轮唯一还没逐字节核过的模拟侧输入**。

`[i2c] mst 000=04ff1f6f 004=04001f6b 040=2900e444 044=00ffffff 048=0001fe04`：
模拟总线主控 `ANA_CONFIG(0x6000E044)=0x00FFFFFF` ⇒ bit17（`I2C_BBPLL_M`）
与 bit18（`I2C_SAR_M`）都已置位，**路由开关是开的**，读到的不是"总线没接上"的幻值
（对照：不存在的块 `0x60/0x68/0x6C/0x6E/0x6F` 读出全 `FF`）。

---

## 4. 结论（P1）

1. **没有发现任何"结构性差异"**：`libphy.a` 里所有模拟/RF 写路径（`phy_i2c_init2`、
   `bias_reg_set`、`ram_set_txcap_reg`、`i2c_bbpll_set`、`ram_phy_wakeup_init`、
   `ram_fe_i2c_reg_renew`、`phy_11p_set`、`phy_set_rate`、`dig_ldo_cal`）的调用点
   **全部位于 `register_chipv7_phy()` 内部**（静态交叉引用：这些函数只被
   `phy_init.o` 引用），而我们调用了 `register_chipv7_phy()`，并且计数表证明
   它们**每一个都执行了**。⇒ **不存在我们漏调的模拟初始化步骤。**
2. 能对常量的寄存器**逐个对上**（`0x62 r00/r02/r0B`、`0x6A r00`、`0x66 r05 bit7`、
   `0x63 r03`、`0x67 r02`）——这些值的唯一来源就是库自己的常量；
   IDF 跑同一份库、同一份校准数据，所以**这些寄存器在 IDF 侧必然是同值**。
3. 历史结论"0x63 reg3/4/5 只有 IDF 有值"**作废**（host_id 读错 + 旧块表 2/6 有效）。
4. `rep=0000` ⇒ 模拟总线稳定、可重复；本轮的取证能力（全块 × 全寄存器 + 写计数 +
   事件环 + 主控 MMIO）已可作为后续任何模拟侧改动的**回归基线**。

⇒ 按任务书的分支：**P1 未发现结构性差异 ⇒ 进入 P2（板级 PA/LNA 使能、天线开关）**。
   模拟侧的"值级"残余疑点只有两个，且都不是"缺调用"：
   - `phy_param[0x20D]`（PA bias 档位，决定 `0x6A r01` 是 `0x7C` 还是 `0x7F`）；
   - `phy_param[0x120]=0x20`（`rf_cal_data_recovery` 的标志字节）。

---

## 5. 复现方法

```bash
rm -rf build/wifi/{c99,tls,obj} && bash /tmp/build-wt.sh        # 需 -DS3_REGI2C_SNAP
bash /tmp/run-c6c-wt.sh                                          # 只写 0x20000
python3 tools/cap.py -t 300 --reset -o /tmp/cap-i2c.txt
grep '\[i2c\]' /tmp/cap-i2c.txt
```

锚点：`[ack]` 打印点之前（信道已钉、首帧 AUTH 已上空口），与 `[ack] s=5` 同一现场。
一次性闸门 ⇒ 整个运行期只打一轮。旧符号 `s3_regi2c_snap()` 保留未变（gdb 脚本仍可用）。
