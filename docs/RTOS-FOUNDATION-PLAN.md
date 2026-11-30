# RTOS 中断/上下文地基重构工程（windowed-ABI）

## 目标
打通 c6LOS 的「硬件 TX-done → ppTask → rcGetSched 附着」链路，使 c6LOS
**自身**完成 AUTH→ASSOC→GOT_IP→HTTPS。这是 294 轮攻坚收敛出的唯一根因
修复，取代此前所有单变量实验。

## 核心矛盾（294 轮证据，勿重复证伪）
- 硬件 TX-done 事件**确实到达 ISR**（`macev=0x79e0` 含 bit7），
  `wDev_ProcessFiq` 分派链完整（`→lmacPostTxComplete`）——中断层正常。
- 断点：`__wrap_pp_post@wifi_glue.c:12033` 的 `if (data==0u) return 0;`
  吞掉 ROM `lmacPostTxComplete` 发的 `pp_post(23, data=0)`，ppTask 的
  index23 分发从不执行。
- 放行实验（sub-58）：ISR 内放行 → 57×`rst:0xc`（非法上下文）；
  任务上下文放行 → 硬件 qidx0 nibble=4（**TxError**）→ retry-fail →
  `rcGetSched` NULL → `rcReachRetryLimit` 自旋。
- **缺的是 IDF 那样的「ISR 安全入队 + ppTask 任务上下文消费」地基**。

## 分解（阶段门，逐门验收）
- **P0 逆向 IDF 地基**：对照 IDF v6.0.1 源码/ELF，精确还原 `pp_post` 的
  ISR-safe 入队与 ppTask 唤醒机制、windowed 上下文切换、
  `lmacProcessTxComplete` 的任务上下文调用条件。产物：IDF 机制对照表。
- **P1 windowed 上下文地基**：实现 ISR 中安全的寄存器保存/恢复 + 消息
  入队，不触发 57×`rst:0xc`。验收：放行 pp_post(23) 无复位。
- **P2 pp_post 信号投递**：`pp_post(23,data=0)` 安全入队，ppTask 任务
  上下文消费并调 `lmacProcessTxComplete`（非 NULL 自旋）。
  验收：无 `sched is null`。
- **P3 TxError 处理**：解决 qidx0 nibble=4，使 TxComplete 走 TxSuccess
  → `rcGetSched` 附着合法 sched。验收：trc bit23 被清、`m f auth` 出现。
- **P4 端到端**：AUTH→ASSOC→GOT_IP→HTTPS。

## 验收标准
- c6LOS 自身日志：`GOT_IP 192.168.68.120`、`[https] status=200`、
  `<title>腾讯网</title>`（IDF 旁证不算）。
- `rst:0xc=0`、无 `sched is null`、trc bit23 清、`m f auth` 出现。
- 基线不破坏：`cone0=126 tx=9 apfound=1`、默认构建不受影响。

## 风险与纪律
- windowed 窗口溢出（历史 `excvaddr=0x1a4`）须严格遵循 §412/§1960 帧链写法。
- 硬件 TxError 可能源于 PHY/时序，非纯软件可解——P3 若为硬件层须如实报告。
- **保留已提交的 `S3_IC_SET_TRC`、`S3_VIF_NODE_FIX` 修复（门控，勿回退）**。
- 仅 `/tmp/run-extra.sh` 烧 0x20000；绝不手改分区表/bootloader；
  GDB 必 `monitor resume`+`detach`；每次只改一个变量。
- 多周工程，可跨多个 goal 轮次；每阶段完成必须真板验证并由监督者提交。

## P1 进展（第2轮，sub-60）
- 门控开关（默认全关、零回归）：`S3_OSI_ISR_SAFE`（槽48 yield-pending，
  任务上下文消费）、`S3_OSI_ISR_Q`（槽104 无阻塞 try_put + hptw 修复）、
  `S3_OSI_ISR_INISR`（is_from_isr=port_in_isr）、`S3_OSI_ISR_CRIT`
  （槽40/44 rsil 实验——真板 67×rst:c，不可启用，需 P1b）、
  `S3_PP23_PASS`（放行 pp_post(23,data=0)）。
- **关键实证**：`hptw=1` 变体（强制 ISR 内走槽48 pending）使 rst:0xc
  从 57→**0**，日志出现 `sched is null` ⇒ 信号已到 ppTask/
  lmacProcessTxComplete，**OSI 槽造成的复位已消除、投递链打通**。
- 剩余卡点：`sched is null`（nibble=4 TxError，P3 范畴）、
  `lmacTxDone+0x7d` 软件自旋（lmacIsIdle()==0，hptw=0 变体）、
  真临界区 rsil 致 67×rst:c（P1b windowed 地基）。
- 默认构建零回归：`cone0=126 tx=9 rst:c=0 apfound=1`、bin md5 未变。

## P3 取证结论（第3轮，sub-61）—— 工程方向重大调整

**TX 提交链与 IDF 逐指令一致，P1b 地基重构不再投入**：
- objdump 对比 `hal_mac_tx_set_ppdu`（c6 0x42027610 / IDF 0x42060fd4）、
  `hal_mac_txq_enable`：opcode 相同；ROM `ppTxPkt`/`lmacRequestTxopQueue`
  零 MMIO 写（只写 RAM 描述符）。真 DMA 寄存器写在 flash HAL，c6/IDF 一致。
- `0x60033d14` 只被 hal_init/deinit 触碰，**非逐帧 kick**（推翻此前假设）。
- GDB 真板：TXQ `0x60033d00=0xc06d524c`（valid+enable+desc 已装载）、
  MAC 事件 `0x60033c3c=0x79e0`（TX-done 到达）、PMD q0 `(>>12)&0xF=4`。
- nibble=4 = 已发生的发送尝试失败（collision/AckTimeout），**不是引擎未启动**。

**结论**：软件 TX 链无差异、描述符已提交、TX-done 已到达 ⇒ 瓶颈不在
windowed 临界区地基（P1b 不改善 assoc/GOT_IP），而在**闭源 LMAC/PHY↔
空口边界**（PPDU 是否真的辐射、AP 为何不 ACK）。这需要 SDR 空口抓包，
软件层不可达，属硬件/闭源层。

**工程调整**：P1b/P2 的地基重构假设被证伪——按证据不再投入高风险 ISR
重写。已保留 P1 的 OSI 槽安全化基础设施（门控、零回归）。后续唯一有价值
的方向是空口取证（需 SDR 设备，当前只有单板）。
