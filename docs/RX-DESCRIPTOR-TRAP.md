# RX 坏描述符 TRAP 根因（已定位，修复待验证）

## 症状

两类 TRAP，都发生在端口侧的 13 信道扫描（`[cs]`）过程中：

```
*** TRAP cause=00000003 pc=4037d9eb ps=00060810 vaddr=40000000 a3=ffffffc8
    (a3 = 0xffffffc8 = -56，库在 wDev_SnifferRxData 里 memcpy)
*** TRAP cause=0000001d pc=40387cb6 vaddr=1002c300 a0=80040b5e
```

伴随 `h0=deadbeef` 的垃圾 rxinfo（`[rxg] chk=16404 drop=9 h0=deadbeef L=432`），
以及库自己的日志 `scan end: arg=0xdeadbeef, status=1151327789`。

## 根因（sub-143 定位，见 `/tmp/sub143-rxguard.patch`）

**空闲 RX 缓冲的 `length` 域必须写 `size`，不能写 0。**

- 旧空闲态控制字 `0x80000640`：
  - bit31 = 1（own）
  - bits12..23 = length = **0**
  - bits0..11 = size = 0x640 = 1600
- 库的 `wDev_ProcessRxSucData` 走到 sniffer 闸门时判断 `rxinfo[0]` 的 bit31。
  未被 DMA 写过的缓冲里 `rxinfo[0]` 正是 **`0xDEADBEEF`**（bit31=1）⇒ 进入闸门，
  然后算
  ```
  n = length(0) - 44 - align(csi)
  ```
  - `csi=0`  → n = -44（`a3=0xffffffd4`）
  - `csi=12` → n = -56（`a3=0xffffffc8`）
- 负长度交给 `memcpy` ⇒ 读穿 4 GB 地址空间 ⇒ `vaddr=40000000` 处 TRAP
  （`cause=3` = LoadStoreError）。
- 库自己的空闲态（`wDev_Rxbuf_Init` / `wDev_AppendRxBlocks`）一律写
  `length=size`，即控制字 `0x80640640` —— 真板 `[rx1] … ctl=80640640 dl=1600`
  正是这个正确编码。

## 正确修复

空闲缓冲初始化时把 `length` 写成 `size`（`0x80640640` 这种编码），
则 `n = 1600 - 44 - align(csi)` 恒为正，sniffer 闸门不再算出负长度。

## 注意（重要）

- sub-143 应用该修复后 TRAP 消失（`[cs] done`、13 信道跑完、TRAP=0），
  但同一构建里端口侧 RX 计数塌陷（`[cs]` 全 0、`[csa] rssi=155` 解析错位），
  该构建的 `[rxd] drop` 只有 4 条，故**无法区分是修复本身还是同轮的
  守卫/解析改动造成的**。
- 连续两轮（sub-141 / sub-143）都出现"改 RX 路径 ⇒ RX 塌"，
  后续任何 RX 路径改动必须先建立"改前 `[cs] ch=1 bcn>0`"基线，
  改后立即复测，且**一次只改一件事**。
- 该修复补丁存档：`/tmp/sub143-rxguard.patch`；诊断补丁：`/tmp/sub141-diag.patch`。
