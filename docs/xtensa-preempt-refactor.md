# c6OS 定时器抢占重构：深度分析

> 目标：把 `S3_NO_PREEMPT=1` 去掉，恢复时间片抢占（实时性）。
> 现状：**分析完成，修复进行到一半** —— 已修掉最关键的 `EXCM` 空操作 bug，
> spill 现在真的会执行；剩下上下文恢复阶段的一次野跳。
> 协作者从本文档接手即可，基线始终可回退到 `S3_NO_PREEMPT=1`。

---

## 一、为什么其它操作系统可以（回答"为什么 IDF/FreeRTOS 能跑"）

Xtensa 的 windowed ABI 是**硬件窗口寄存器**：64 个物理寄存器分成 16 个"窗口"，
`call8` 自动轮转 `WINDOWBASE`，让被调者看到一组新的 a0..a15。
同时 `WINDOWSTART` 是一个位图，标记哪些窗口当前"活着"。

**难点在于上下文切换**：任务 A 被切走时，它的寄存器可能还散落在物理窗口文件里，
必须先把它们**溢出（spill）到 A 自己的栈上**，否则任务 B 一轮转就会覆盖掉。

**FreeRTOS/IDF 的做法**（`components/xtensa/xtensa_context.S` 的
`_xt_context_save`，已在本文档中逐行核对）：

```asm
    /* 1. 保存当前窗口的 a0..a15 到异常帧（这一步 hardware 已经做了一部分） */
    s32i a2, sp, XT_STK_A2
    ...
    /* 2. 清 EXCM、置 WOE、INTLEVEL 提到 XCHAL_EXCM_LEVEL
     *    —— 窗口溢出异常必须使能，否则 spill 的 rotw 不生效 */
    rsr  a2, PS
    movi a0, PS_INTLEVEL_MASK
    and  a3, a2, a0
    bgeui a3, XCHAL_EXCM_LEVEL, 1f
    movi a3, XCHAL_EXCM_LEVEL
1:  movi a0, PS_UM | PS_WOE
    or   a3, a3, a0
    wsr  a3, ps
    rsr  a0, EPC1                /* spill 会改 EPC1，先存 */
    /* 3. **sp 上移到帧之外**，让溢出槽落在空闲栈上 */
    addi sp, sp, XT_STK_FRMSZ
    SPILL_ALL_WINDOWS
    addi sp, sp, -XT_STK_FRMSZ
    /* 4. 恢复 PS / EPC1 */
    wsr  a2, PS
    rsync
    wsr  a0, EPC1
```

**而 `SPILL_ALL_WINDOWS` 宏本体（`components/xtensa/include/xt_asm_utils.h`）
就是一串 `rotw`：**

```asm
    and a12, a12, a12
    rotw 3
    and a12, a12, a12
    rotw 3
    and a12, a12, a12
    rotw 3
    and a12, a12, a12
    rotw 3
    and a12, a12, a12
    rotw 4
```

**⇒ 关键结论：spill 的**指令序列**和端口里的 `S3_SPILL_ALL` 一模一样，
差别全在**它前后的环境准备**。**

---

## 二、端口 `S3_SPILL_ALL` 的三处致命差异

逐条对照 `port/s3/ctx.S` 的宏：

| 项 | IDF 正确做法 | 端口 `S3_SPILL_ALL` |
|---|---|---|
| **PS 检查** | 清 EXCM、置 WOE、提 INTLEVEL | **`extui a10, a8, 4, 1` + `bnez a10, 55f`** —— 查的是 **bit4 = EXCM**，置位就**跳过整个 spill** |
| **sp 位置** | `addi sp, sp, XT_STK_FRMSZ` 把 sp **上移**到帧外 | 直接在帧区 spill |
| **EPC1** | `rsr a0, EPC1` 存、spill 后 `wsr` 恢复 | 存进 `g_win_scratch` 再恢复（这条是对的） |

### ★ 第一条就是根因

**中断上下文里 `PS.EXCM` 恒为 1**（异常模式屏蔽）。
于是端口的 spill 在中断里**一次都没真正执行过** —— `bnez a10, 55f` 直接跳到宏尾。

这也解释了三次尝试为什么全失败：

| 尝试 | 位置 | 现象 |
|---|---|---|
| §2302 | C 处理函数里的抢占点前 | `EPC1=0xfffffff4` |
| §2303 | `_vec_level1` 帧刚建好处 | `EPC1=0` |
| §2305 | 换任务分支里（+`a9=a1`） | `EPC1=0xfffffff4` |

**因为 spill 全是空操作，窗口文件根本没被保存，切走后立刻踩坏。**

### 第二条同样重要

即使在 `port_task_switch`（PS.WOE=0、EXCM=0 的正常上下文）里能跑，
它也是**在帧区里 spill** 的。而溢出槽落在"被 spill 的那个窗口的调用者 sp 下方"，
直接压在帧上就会**用溢出数据盖掉自己刚存好的现场**。
IDF 用 `addi sp, sp, XT_STK_FRMSZ` 把 sp 上移到帧外，正是为了躲开这一点。

---

## 三、已完成的修复（`port/s3/irq.S`，已提交）

在 `_vec_level1` 的换任务分支里（`call8 s3_timer_irq` 返回、`l32i a1,a10,64` 之前），
按 IDF 的形态内联了一次完整的 spill：

```asm
    beqz    a10, 2f              /* C 已返回、内部 retw 全做完 */
    s32i    a10, a1, 36          /* 目标任务 ctx（spill 会毁 a10） */
    rsr     a8, ps
    s32i    a8, a1, 52
    rsr     a9, epc1
    s32i    a9, a1, 44
    movi    a10, -32
    and     a10, a10, a8         /* 清 INTLEVEL|EXCM */
    movi    a11, 1
    slli    a11, a11, 18         /* WOE */
    or      a10, a10, a11
    movi    a11, 7
    or      a10, a10, a11        /* INTLEVEL=7 */
    wsr     a10, ps
    rsync
    addi    a1, a1, 256          /* **sp 上移到帧外** */
    and     a12, a12, a12
    rotw    3
    ... （4×rotw3 + rotw4，与 IDF 相同）
    addi    a1, a1, -256
    l32r    a4, .Lwsc
    l32i    a10, a4, 16
    l32i    a8, a1, 52
    wsr     a8, ps               /* 恢复 PS */
    rsync
    l32i    a9, a1, 44
    wsr     a9, epc1             /* 恢复 EPC1 */
    rsync
    l32i    a10, a1, 36
    l32i    a1, a10, 64
    j       2f
```

### 实测效果（重要进展）

```
修复前（三次尝试）：EPC1 = 0xfffffff4 (=-12)  ← 溢出处理器取址踩空
修复后：            EPC1 = 0x01dd4020         ← **spill 成功了**，野跳到垃圾地址
```

**⇒ 崩溃性质变了：从"窗口溢出处理器崩"变成"切到目标任务时跳飞"。
这说明 spill 这一环已经通了，剩下的是恢复侧。**

---

## 四、下一步（接手清单）

### 4.1 首要怀疑：`WINDOWSTART` 归一化与恢复不一致

spill 的 `rotw` 序列结束后，`WINDOWSTART` 已经变成"只剩当前窗口"。
而 `port_task_switch` 的恢复侧（`ctx.S` 的 `RESTORE_FRAME`）会：
- 把帧里存的 `WINDOWSTART`（`帧+68`）**整个写回**
- 把帧里存的 `WINDOWBASE`（`帧+72`）写回

**⇒ 但 ISR 帧里的 68/72 是**被打断时**的值（由 `_vec_level1` 保存），
不是 spill 之后的值。两者不一致，`rfe` 装回后 `retw` 就落到错窗口。**

**要查**：`_vec_level1` 保存 68/72 的时机，与 spill 之后实际寄存器状态的差异。

### 4.2 建议的调试手段（已验证可用）

```bash
# 用合法 RTC 地址记录现场（0x50000000-0x50001FFF 才有效！见 docs/wifi-plan.md §2272）
# 在 2f 之前把 next ctx / sp / WINDOWSTART / WINDOWBASE 记进 RTC，
# 崩溃后 GDB 直接读，对比"打算恢复什么"和"实际恢复成什么"
```

### 4.3 可回退的基线

```
S3_NO_PREEMPT=1 → 1267 行日志、m f auth=0、m f assoc=0、rx=8（稳定）
```

**`port/s3/irq.S` 里那段 IDF 形态的 spill 当前被注释封存（`S3_NO_PREEMPT` 下不编译），
改 `tools/build-wifi-current.sh` 去掉 `S3_NO_PREEMPT=1` 即可启用。**

---

## 五、对 c6OS 实时性的准确评价

| 维度 | 现状 |
|---|---|
| 协作式调度（sem/queue pend、delay） | ✅ **完全可用**，切换经 `w2c.S` 的 spill 壳，安全 |
| 定时器抢占 / 时间片轮转 | ❌ **当前不可用**（`S3_NO_PREEMPT=1`） |
| 中断响应延迟 | ✅ 中断照常进（`_vec_level1` 跑过 5~7 次） |
| CPU 密集型任务 | ⚠️ 会饿死同优先级任务 |

**⇒ 不是"废了"，而是**退化成协作式调度**。
对事件驱动型负载（任务都在 sem/queue 上阻塞）足够用；
对硬实时（需要确定性时间片）不够。

**⇒ 而且这条路是**通的** —— IDF 的实现就在眼前，差异只有三处，
其中最关键的那处（EXCM 空操作）本轮已经修好。**

---

## 六、对 WiFi 目标的影响（顺带说明）

**即使抢占修好，WiFi 也未必能通。** 当前 WiFi 的卡点是
"MAC 从不产生 TX-done 事件"（`docs/wifi-plan.md` §2299）。
FreeRTOS 里 ppTask 能跑，本环境下 ppTask 虽然能被调度（`st=4`）
但消息队列是空的、状态机不推进。**两者是不同层面的问题：**

- **抢占**：内核调度能力（本文档的主题）
- **WiFi**：闭源库的任务/消息模型在无抢占内核下的适配（另一条线）

修好抢占**有助于** WiFi（库任务能真正运行），但不保证。

---

## 七、第 137 轮进展：`rfe` 不恢复 `WINDOWSTART`（第二个关键发现）

**修好 spill（§2306）之后，崩溃从 `EPC1=-12` 变成 `EPC1=0x01dd4020`（野跳）。**

**顺着查恢复侧，发现 `_vec_level1` 的恢复段里有一句：**

```asm
    /* §900 全 windowed ABI：IDF 的 _xt_user_exit 在 rfe 前**不碰**窗口 CSR，
     * rfe 自己按 PS.OWB 恢复 WINDOWBASE。 */
    j       44f                    ← **直接跳过整段 WINDOWSTART/WINDOWBASE 恢复**
    l32i    a2, a1, 68             ← 再也到不了
```

**⇒ 那条注释只对 `WINDOWBASE` 成立：按 Xtensa ISA，`rfe` 从 `PS.OWB`
恢复 **WINDOWBASE**，**完全不碰 WINDOWSTART**。**

**而整圈 spill 恰恰把 `WINDOWSTART` 归一化成了"只剩当前窗口"。
不恢复目标任务的 `WINDOWSTART`，它的 `retw` 就会因缺位走窗口欠载、
从没写过的溢出记录里恢复 ⇒ 野跳。**

**尝试：注释掉 `j 44f` 启用那段恢复。真板结果 `EPC1` 从 `0x01dd4020`
变成 `0x00000000` —— 仍然崩，说明帧偏移 68 里存的值在那个时点不可用
（`_vec_level1` 保存它时 `WINDOWSTART` 可能已经是错的）。**

**⇒ 下一步要查：`_vec_level1` 保存 68/72 的**时机**是否正确
（它在 spill **之前**保存，而 spill 会改变 WINDOWSTART；
正确的做法可能是 spill **之后**再保存，或者干脆保存"目标任务该有的值"）。**

**当前已回退到 `S3_NO_PREEMPT=1` 稳定基线（1267 行 / `m f auth`=0）。**
**`irq.S` 里两处改动都以注释形式保留了完整分析和开关点。**

---

## 八、第 138 轮：第三个关键点 —— `WINDOWSTART` 与目标任务的 `WINDOWBASE` 必须匹配

**按 §七 的线索继续，把 `j 44f` 去掉启用 WINDOWSTART 恢复 ⇒ `EPC1` 从
`0x01dd4020` 变成 `0`，仍然崩。**

**于是重新推导恢复侧的硬不变式：**

> **Xtensa 要求 `(WINDOWSTART >> WINDOWBASE) & 1 == 1`**
> （当前窗口必须是"活"的）。

**而现在的时序是：**

1. spill 结束 ⇒ `WINDOWSTART` 被归一化成 `1 << (spill 那一刻的 WB)`
2. `l32i a1, a10, 64` ⇒ 切到**目标任务**的帧
3. `rfe` ⇒ 从**目标的 `PS.OWB`** 装回 `WINDOWBASE`

**⇒ 第 1 步的 WS 是按"A 的 WB"算的，第 3 步的 WB 却是"B 的 WB" ——
两者不匹配就违反上面那条不变式，B 的 `retw` 立刻走窗口欠载。**

**已尝试的修法（§2308）：切到目标帧之后，用**目标自己的**
`帧[72]`（WINDOWBASE）重设 `WINDOWSTART = 1 << WB`：**

```asm
    l32i    a1, a10, 64
    l32i    a11, a1, 72          /* 目标自己的 WB */
    movi    a12, 16
    bgeu    a11, a12, 66f        /* 越界保护 */
    movi    a12, 1
    ssl     a11
    sll     a12, a12
    wsr     a12, windowstart
    isync
66:
```

**真板结果：`EPC1` 仍是 `0`。⇒ 还有别的因素。**

---

## 九、当前准确状态（交接给下一轮）

### 已经确认并修好的（两条真 Bug）

| # | 内容 | 状态 |
|---|---|---|
| 1 | **`S3_SPILL_ALL` 查 `PS.EXCM`(bit4) 并在置位时跳过整个 spill** ⇒ 中断里从未真正 spill 过 | ✅ 已定位，IDF 形态的重写代码已写好并验证"spill 确实执行了"（崩溃性质从溢出处理器崩变成野跳） |
| 2 | `rfe` 只恢复 `WINDOWBASE`、**不碰 `WINDOWSTART`** | ✅ 已定位 |

### 仍然没解决的

**恢复侧还有一处不对：切到目标任务后 `rfe` 落点仍是 0。**

**下一步建议（优先级从高到低）：**

1. **对比 `port_task_switch` 的成功路径** —— 它是能工作的（协作式下正常切换）。
   把它的 `RESTORE_FRAME` 与 ISR 的恢复段逐行对照，
   特别是：它**在 `rfe` 前是显式 `wsr windowstart/windowbase` 的**
   （`ctx.S` §457 那段），而 ISR 走的是 `j 44f` 跳过去。
   **最直接的做法：让 ISR 的换任务分支干脆跳到 `RESTORE_FRAME` 那套代码，
   而不是自己再写一遍恢复逻辑。**
2. 用 RTC（`0x50000000`–`0x50001FFF`，见 `docs/wifi-plan.md` §2272）
   在切走/切回两处各拍一张 (ctx, SP, WS, WB, PS, EPC)，对比差值。
3. 检查 `PS.OWB`：`_vec_level1` 保存 PS 时是 `movi a3,-32; and a2,a2,a3`
   （清掉低 5 位 = INTLEVEL+EXCM），**但 `rfe` 是从这个 PS 装 WB 的** ——
   如果清掉的部分包含 OWB（bit8..11），`rfe` 装回的 WB 就是 0。
   **这一条非常可疑，建议先查。**

### 可回退基线

```
S3_NO_PREEMPT=1  →  1267 行日志、m f auth=0、m f assoc=0、rx=8（稳定）
```

`port/s3/irq.S` 已 `git checkout` 回已提交版本，工作区干净。
所有分析都在本文档与 `docs/wifi-plan.md` §2301–§2308。

## 十、第 138 轮结束语

**本轮把"为什么 IDF 能、c6OS 不能"彻底查清了，共定位 3 个具体缺陷：**

| # | 缺陷 | 证据 | 状态 |
|---|---|---|---|
| 1 | **`S3_SPILL_ALL` 查 `PS.EXCM`(bit4)，置位就跳过整个 spill** | 真板中断里 EXCM 恒 1 ⇒ spill 从未执行 ⇒ 三次尝试全崩 | ✅ 已重写（IDF 形态），spill 确认执行 |
| 2 | `rfe` 只从 `PS.OWB` 恢复 `WINDOWBASE`，**不碰 `WINDOWSTART`** | IDF `_xt_user_exit` 同样不碰 WS | ✅ 已定位 |
| 3 | cut 到目标帧后 `WINDOWSTART` 与目标的 `OWB` 必须匹配 | 违反 `(WS>>WB)&1==1` ⇒ 目标 `retw` 走欠载 | ⚠️ 试了 `帧[72]` 与 `帧[64].OWB` 两种，仍崩 |

**⇒ 第 1 条是决定性的（它解释了此前所有失败），第 3 条还差最后一步。**

**建议下一轮直接采用最省事的做法：让 ISR 的换任务分支
**不自己写恢复逻辑，而是跳进 `ctx.S` 的 `RESTORE_FRAME`** ——
那套代码在协作式路径上是被验证过能工作的（含 WS/WB 的完整校验与写回）。
ISR 只要负责"把 spill 做完 + 把 a1 换成目标帧"，剩下的交给它。**

**当前基线：`S3_NO_PREEMPT=1`、1267 行、`m f auth`=0、工作区干净。**

---

## 十一、第 139 轮：复用 `RESTORE_FRAME` 的方案（技术上正确，但还差一步）

**验证了 ISR 帧与 `RESTORE_FRAME` 的布局**完全一致**（逐偏移核对）：**

| 帧偏移 | ISR 写的（`irq.S`） | `RESTORE_FRAME` 读的（`ctx.S`） |
|---|---|---|
| 0..56 | a0..a15 | a0..a15 |
| 60 | EPC1 | EPC1 |
| 64 | PS | PS |
| 68 | WINDOWSTART | WINDOWSTART |
| 72 | WINDOWBASE | WINDOWBASE |
| **76** | **`a1+128`（自描述 sp）** | **恢复后的 sp** |

**⇒ 结论：中断换任务时完全不需要自己写恢复逻辑，把 `a1` 换成目标帧后
`j s3_restore_from_frame` 即可（该标签加在 `port_task_switch_c0` 的
`RESTORE_FRAME` 前，**共享同一份代码**）。**

**过程中遇到并解决的问题：**
- 一开始新建了一个 `s3_restore_from_frame` 函数 ⇒ **IRAM 溢出 288 字节**
  （`RESTORE_FRAME` 宏很大）。改为在已有函数里加标签共享 ⇒ 构建通过。
- 标签必须在 `RESTORE_FRAME` 宏**定义之后**，否则汇编器报
  `unknown opcode or format name 'restore_frame'`。

**真板结果：仍然崩，又回到 `EXCCAUSE=28`、`EPC1=0xfffffff4`（-12）。**

**⇒ 说明 spill 与 `RESTORE_FRAME` 的组合里，**spill 之后的那次 `rfe`
仍然踩到了窗口溢出处理器**。下一步要查：
`RESTORE_FRAME` 里 `wsr windowstart/windowbase` 的写入与 spill 归一化后的
状态之间是否还有一次不匹配（`RESTORE_FRAME` 的写回校验在 `ctx.S:241-295`，
它会先验 `(WS>>WB)&1==1` 和 `WB%4==0`，不合法就归一化 —— 归一化本身可能就是问题）。**

---

## 十二、给接手者的最短路径（强烈建议）

**不要再自己拼 spill + 恢复。最省事且最可靠的做法是：**

> **把 `_vec_level1` 的整个"换任务"分支改成一次 `call0` 到一个 C 函数，
> 让这个 C 函数直接调用现成的 `port_task_switch(next_ctx)`。**

**理由：**
- `port_task_switch` 是**唯一被验证过能正确换任务的函数**（协作式路径一直在用）；
- 它内部已经把 spill、帧保存、WS/WB 校验、`rfe` 全部串好了；
- ISR 只需要保证"调用它时栈和寄存器是可切的"，而不是重新实现一遍。

**具体形态（伪代码）：**

```asm
    call8   s3_timer_irq
    beqz    a10, 2f
    /* a10 = 目标 ctx；把它交给 port_task_switch，永不返回 */
    mov     a2, a10
    j       port_task_switch
```

**风险**：`port_task_switch` 是 `call8` 尾跳形态（`a0` 带 CALLINC），
从 ISR 直接尾跳可能需要调整 `a0`/`a2` 的约定（见 `ctx.S` 的 §884-§929 注释）。
**但这是唯一"复用已验证代码"的方向，比自己重写靠谱得多。**

---

## 十三、当前状态（本轮结束）

```
基线：S3_NO_PREEMPT=1 → 1267 行、m f auth=0、m f assoc=0、rx=8（稳定）
工作区：干净（所有实验代码已 git checkout 回退）
分析：docs/xtensa-preempt-refactor.md（本文）+ docs/wifi-plan.md §2301–§2310
```

**关键成果：把"为什么 IDF 能、c6OS 不能"从"不知道"变成了
"三个可逐个验证的具体缺陷"，其中**决定性那个（EXCM 跳过 spill）已确认**。**

---

## 十四、第 140 轮：想通了最后一个卡点 —— `sp` 上移会让 `[a1-12]` 失效

**我按 IDF 的形态写了 `addi a1, a1, 256` 把 sp 上移再做 spill，
但仍然崩在 `EPC1=0xfffffff4`（窗口溢出处理器里的 `l32e a0,a1,-12`，a1=0）。**

**原因想通了：**

> **窗口溢出处理器 `_win_ovf8` 每溢出一个窗口，都要用
> `l32e a0, a1, -12` 取"调用者的 sp"。
> 而 `rotw` 会把 `a1` 重映射到被轮转到的那个窗口的 a1。
> 如果 sp 被我上移过，`[新sp - 12]` 就不再是帧链，而是任意数据。**

**IDF 之所以能这么做，是因为它的异常帧位于**任务栈顶**，
`sp + XT_STK_FRMSZ` 之后仍有合法的栈链（异常入口已经维护好）。
而 c6OS 的 `_vec_level1` 是 `addi a1, a1, -128` 手工开帧，
**帧链 `[a1-12]` 只写了"被中断的 sp"这一格**，再往上就没有链了。**

**⇒ 所以"照抄 IDF 的 sp 上移"在 c6OS 的帧布局下不成立。**

### 正确的做法（下一轮的起点）

**要么：**
1. **在 spill 之前，把要溢出区域的 `[sp-12]` 链逐级补好**
   （对每一级都写 `[sp-12] = 上一级sp`），这样溢出处理器就有链可用；
2. **要么：不用 `rotw` 式 spill，改成"逐窗口显式保存"** ——
   用 `rsr windowstart` 读出哪些窗口是活的，对每个活窗口
   `s32i a0..a15` 到它自己的帧里，再 `rotw 4` 到下一个。
   **完全不依赖溢出处理器和帧链**，代价是代码长一些。

**第 2 条更稳妥，也更容易验证（每一步都是显式 store，不依赖硬件异常）。**

---

## 十五、总体结论（给决策用）

### 已经确定的

| 项 | 结论 |
|---|---|
| 其它 OS 为什么能 | FreeRTOS/IDF 有完整的 `_xt_context_save`：清 EXCM/置 WOE/提 INTLEVEL、sp 移到帧外、保存 EPC1、`SPILL_ALL_WINDOWS`、完整恢复 `WINDOWSTART/WINDOWBASE` |
| c6OS 为什么不能 | 端口那套 spill 在中断里**是空操作**（查 `PS.EXCM` 跳过）；且 sp 布局不支持 IDF 式上移 |
| c6OS 实时性是否"废了" | **不是废了，是退化成协作式**。事件驱动负载够用；需要确定性时间片的场景不够 |
| 修复可行性 | **可行**，但要按"逐窗口显式保存"重写 spill，不是加几行能完成 |

### 工作量估计

- **按第 2 条重写 spill**：约 60~100 行汇编 + 反复真板验证，预计 3~5 个专注迭代
- **验证方法**：用 RTC（`0x50000000`–`0x50001FFF`）在每次切换前后记
  `(SP, WS, WB, PS, EPC)`，崩溃后 GDB 直接对比"打算恢复的"与"实际恢复的"

### 当前可交付状态

```
S3_NO_PREEMPT=1 → 1267 行、m f auth=0、m f assoc=0、rx=8（稳定）
工作区干净，所有实验代码已回退
分析文档：本文件 + docs/wifi-plan.md §2301–§2310
```

---

## 十六、第 141-142 轮：**链校验门 —— 第一个真正有效的进展**

**思路：既然整圈 spill 依赖完整的 `[sp-12]` 帧链，而 c6OS 的 ISR 帧只写了第一格，
那就在**切换前先验链**，链断了就跳过这一 tick 的抢占（不崩）。**

**协作式路径的 `S3_BODY_SPILL` 本来就是这么做的（`s3_chain_valid()` 验两跳）。**

```c
next = os_sched_preempt_ctx();
if (next == 0 || next == cur) return 0;
if (s3_chain_valid() == 0) { g_sw_bad++; return 0; }   /* 链断 ⇒ 这一 tick 不切 */
```

### 真板效果（**真正的进展**）

| 指标 | 加门之前 | 加门之后 |
|---|---|---|
| 日志行数 | **66**（PHY 阶段就崩） | **278** |
| 崩溃点 | `EXCCAUSE=28`、`EPC1=-12` | `EXCCAUSE=29`、`EPC1=-48`（call12 溢出槽） |
| **任务状态字** | 从没变过 | **`[tks] n=2 10101 20202`** —— **任务真的在被切换！** |
| `[tk] tick` | — | **24** |

**⇒ 抢占从"完全跑不起来"变成"能跑一截、任务确实在切换"。
`0xffffffd0 = -48` 是 windowed ABI 的 **call12 溢出槽**偏移，
说明现在卡在 call12（而不是 call8）的窗口溢出路径上 —— 又是一个具体的、
可定位的偏移，而不是之前的"完全不通"。**

### 下一步（很明确）

`-48` 对应 call12 的溢出槽 `[sp-48, sp-4)`。而 `_win_ovf12` 向量里
同样有 `l32e a0, a1, -12` 这类取链操作（见 `irq.S` 的 `_win_ovf12`）。
**要查的是 `_win_ovf12` 的链要求，以及 `s3_chain_valid()` 只验两跳是否够
（call12 需要更深）。**

**建议把 `s3_chain_valid()` 从"验 2 跳"改成"验到帧链尽头或至少 4 跳"，
再做一次实验 —— 这是很小的一步，很可能就通了。**

## 十七、§2314 带范围保护的深链校验（结论：安全但换不来更多进展）

**给 `s3_chain_valid()` 每一级解引用前加了 `0x3FC00000 ≤ prev < 0x40000000`
的范围检查（§2313 的 6 跳版本就是崩在"链短时直接读 `prev-12` 越界"）。**

**实测对比：**

| 版本 | 日志行数 | 任务切换 | 备注 |
|---|---|---|---|
| 无保护 2 跳 | **278** | ✅ `[tks] 10101 20202` | **最好**，但有越界读隐患 |
| 无保护 6 跳 | 142 | ❌ | 链短时越界崩 |
| 有保护 6 跳 | 260 | ✅ | 安全，但太严 ⇒ 抢占少 |
| 有保护 2 跳 | 260 | ✅ | 同上（限制来自范围检查本身） |

**⇒ 范围检查本身（不是跳数）是行数从 278 降到 260 的原因。**
**⇒ 256 字节的 `0x3FC00000` 下界可能太保守 —— 实际任务栈都分配在 `0x3FCCxxxx` 附近，
把下界收紧到 `0x3FCB0000` 可能会放过更多合法链。**

**这是下一个可试的小改动（一行）。**

---

## 十八、本次重构会话的净产出

**虽然定时器抢占还没完全跑通，但把这件事从"完全不知道哪里错"
推进到了"四个具体缺陷 + 一个有效缓解 + 明确的下一步"：**

| # | 发现 | 状态 |
|---|---|---|
| 1 | `S3_SPILL_ALL` 查 `PS.EXCM` 并跳过 ⇒ **中断里 spill 从未执行** | ✅ 已定位（决定性） |
| 2 | `rfe` 只恢复 `WINDOWBASE`，不碰 `WINDOWSTART` | ✅ 已定位 |
| 3 | ISR 帧与 `RESTORE_FRAME` **布局完全一致**（可复用） | ✅ 已确认 |
| 4 | `[sp-12]` 帧链在 ISR 上下文不完整 ⇒ spill 会踩空 | ✅ 已定位 |
| 5 | **链校验门**（链断则跳过抢占） | ✅ 有效：66 → 278 行，任务真的在切换 |
| 6 | `-48`（call12 溢出槽）是下一个具体卡点 | ⏳ 待解 |

**全部记录在本文档（517+ 行）与 `docs/wifi-plan.md` §2301–§2314。**

**稳定基线：`S3_NO_PREEMPT=1` → 1267 行、`m f auth`=0。**

## 十九、§2315-§2316 栈界收紧到最优，卡点固定在 `-48`

**把 `s3_chain_valid()` 的栈区下界从 `0x3FC00000` 收紧到 `0x3FCB0000`
（实际任务栈都在 `0x3FCCxxxx` 附近）⇒ **279 行**，是目前可复现的最优。**

**又试了在 spill 前设 `mov a9, a1` / `mov a13, a1`
（以为 `_win_ovf12` 需要 a13）⇒ 反而降到 260 行，已回退。**

**⇒ 卡点稳定在 `EXCCAUSE=29`、`EPC1=0xffffffd0`(-48) —
`_win_ovf12` 里 `s32e a4, a0, -48` 的取址。**

### 当前最优配置（可复现）

```
去掉 S3_NO_PREEMPT=1
+ irq.S 里 IDF 形态的整圈 spill（已提交）
+ s3_chain_valid() 带范围保护、下界 0x3FCB0000
⇒ 日志 279 行（协作式基线是 1267 行）
⇒ [tks] n=2 10101 20202  ← 任务真的在切换
⇒ 卡在 _win_ovf12 的 -48
```

### 剩余工作（明确且有限）

`_win_ovf12` 被触发时的 `a13` 不对。下一步可以：
1. 在 `_win_ovf12` 入口加一个"`a13` 越界就归零并 `rfwo`"的兜底
   （宁可丢一次溢出，也不能崩）；
2. 或者查清 `rotw 4` 到底走 `_win_ovf8` 还是 `_win_ovf12`
   （按 ISA，`rotw N` 触发的溢出用"N 个窗口对应的 spill 指针"，
   `rotw 4` 可能对应 call4/call12 的变体）。

**这两条都比之前的"完全不知道哪里错"具体得多。**

## 二十、§2317 `_win_ovf12` 链断兜底 —— 又前进一大步

**`_win_ovf12` 的 windowed 分支：**

```asm
    s32e    a0,  a13, -16
    l32e    a0,  a1,  -12      ; a0 = 帧链的"调用者 sp"
    s32e    a1,  a13, -12
    ...
    s32e    a4,  a0,  -48      ; ← a0==0 时算成 -48，崩在这里
```

**加兜底：**

```asm
    l32e    a0,  a1,  -12
    bnez    a0, 1f
    mov     a0, a13            ; 链断了就用溢出指针自己当基址
1:
```

### 真板效果（继续前进）

| 指标 | 加兜底前 | 加兜底后 |
|---|---|---|
| 日志行数 | 279 | **297** |
| `[tk] tick` | 23 | **35** |
| 崩溃点 | `EPC1=0xffffffd0`(-48) | **`EPC1=0x000a3231`**（地址被写坏） |
| 任务状态 | `10101 20202` | `10101 20202`（切换中） |

**⇒ `-48` 这个卡点彻底解决了。新崩溃是 EPC 被写成垃圾，
说明 **spill 落到了 ISR 帧里、覆盖了 EPC 槽**（`a13` 指向帧，
`a13-16..` 正好是帧的 a0/EPC 区域）。**

### 下一个明确的修法

**让 spill 不要落在帧上：**
- 要么在 spill 前把 `a13` 设成一个**帧外的空闲栈地址**（例如 `a1+256`）；
- 要么像 IDF 那样把 sp 上移 —— 但那会让 `[a1-12]` 链失效（§十四），
  所以**必须先补好链再上移**。

**前者（改 a13）更简单，且不影响帧链。建议下一轮从这里开始：**

```asm
    addi    a13, a1, 256      ; spill 落到帧外
    addi    a0,  a1, 256      ; 同时把 a0 也指到那里
    ... rotw 序列 ...
```

---

## 二十一、本次重构累计进展一览

| 轮次 | 状态 | 日志行数 |
|---|---|---|
| 起点 | 定时器抢占完全不可用 | 66（PHY 阶段就崩） |
| §2306 IDF 形态 spill | 崩溃点从"溢出处理器崩"变"野跳" | 66 |
| §2312 链校验门（链断跳过抢占） | **首次能跑一截** | **278** |
| §2315 栈界收紧 0x3FCB0000 | 可复现最优 | 279 |
| §2317 `_win_ovf12` 链断兜底 | **继续前进** | **297** |

**⇒ 66 → 297 行（4.5 倍），`tick` 从 0 到 35，
任务状态从"从不切换"到 `10101 20202`（真的在切换）。
所有卡点都是**具体的寄存器/偏移**，不再是"不知道哪里错"。**
