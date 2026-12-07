> **已归档（2026-12-07）**：本文件描述的是windowed-ABI 中断/上下文地基重构的施工计划，现行文档是 [Makefile](../../Makefile)。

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

## 第2轮取证闭合（sub-62）：collision 子类 + coex/CCA 均无差异

- `lmacProcessCollision@0x42022ccc`（c6）与 IDF `0x4205e188` **逐指令相同**，
  函数内**无任何 CCA 寄存器/状态读取**。分派：pmd 低字节∈{1,3,4,5}
  且第三参=0 → collision；其余 → AckTimeout（独立分支）。
  真板 pmd0=0xa34001（低字节=0x01）→ collision → ShortRetryFail →
  `rcReachRetryLimit@0x420243e0`（instance[11] 达 mib21=0x20=32 次重传耗尽）。
- coex：c6LOS `_coex_init/_coex_enable=osi_stub_ok`；IDF `coex_init_wrapper`
  同为 `movi a2,0; retw`（CONFIG_BT_ENABLED 未设）→ 无差异。
  `hal_mac_tx_set_cca` 逐指令一致；`lmacConfMib` 48B 逐字节相同。
- 真板 GDB：JTAG 栈确认 `#0 rcReachRetryLimit → #1 ShortRetryFail →
  #2 Collision → #3 TxError → #4 TxComplete → #5 ppTask`，现场
  `0x60033cb0=0x2`、`0x60033c50=0x0`（CCA 控制无差异位）。

⇒ **最后一个软件角度彻底闭合**：collision 是真实碰撞/重传耗尽，
非配置差异、非 CCA、非 windowed 地基。瓶颈在闭源 LMAC/PHY↔空口
（PPDU 是否辐射、AP 为何不 ACK），软件层不可达，需 SDR 空口抓包。

## 第3轮取证（sub-63）：AP 模式残留假设证伪 + 新线索 +0x214 被清零

- `ieee80211_hostap_send_beacon_process` 入口门 `g_ic+0x214==1` 或
  (`+0x1e7==1&&+0x1e8!=0`) 在 c6 `0x4202e748` 与 IDF `0x4203ff34` 同形。
- **决定性**：`wifi_init_process` c6 `0x4203f994` 与 IDF `0x4204bc48`
  逐指令相同，都在 `memset(g_ic,0,0x2b4)` 后写 `+0x214=1`、`+0x1ea=1`。
  ⇒ **纯 STA 的 IDF 同样把 +0x214 置 1**（接口初始化位），不是 AP 残留；
  sub-56 对该位的解释不成立。
- 真板 GDB：`+0x214=0`、`+0x1e7=0`、`+0x1e8=0`，vif+0x20=1（STA opmode），
  `+0x1ea=1`；beacon 函数断点 0 命中、beacon 日志 0 ⇒
  sub-56 的 "311× beacon not Tx done" 是旧强制集成实验副作用，非基线状态。
- `S3_PURE_STA`（清 +0x214/+0x1e7/+0x1e8）与基线完全一致 ⇒ no-op。
- `S3_POISON_USED_MSG`（毒化二次派发消息）→ 58×rst:0xc、apfound=0 ⇒
  该路径不能靠毒化解决，已回退。

**新线索（未解）**：`+0x214` init 置 1 但稳态读回 0 ⇒ c6LOS 的 IC 可能被
`wifi_deinit`/init 消息二次派发路径清空，而 IDF 稳态应保持。需静态定位
清零者（OpenOCD 硬件看门点资源不足）。这是当前唯一可查的软件状态差异。

## 第4轮取证（sub-64）：+0x214 清零者静态定位 —— 假设彻底关闭

- 全量 objdump 扫描：c6 29 处 / IDF 14 处写 `g_ic+0x214`；唯一写 0
  处 c6 `0x4202e7ed` 与 IDF `0x4203ffd9` **逐指令一致**（均在
  `ieee80211_hostap_send_beacon_process` 入口）。其余均写 1。
- `wifi_deinit` c6 `0x4203f986` / IDF `0x4204bc3d` 清 `+0x1e9`
  （状态 3），**完全不碰 +0x214** ⇒ sub-63 的 deinit 假设不成立。
- `+0x214=0` 是 beacon 门控的状态后果（该位只门控 beacon TX），
  不能解释 collision；`S3_PURE_STA` 已证 no-op。
- **不存在可单变量阻止的 c6 特有清零路径** ⇒ 无软件动作可做。

⇒ 第2-4轮所有软件状态差异假设（coex/CCA、AP 模式残留、+0x214 清零者）
全部关闭；collision 定位在闭源 LMAC/PHY↔空口（TX-done 到达、nibble=4、
重传耗尽），软件层不可达，需 SDR 空口证据。工程软件侧取证穷尽。

## 第5轮取证（sub-65）：运行时 TX/IC/RC 字段批量对比 —— 软件层穷尽

- 从 IDF/c6 ELF objdump 提取 18 项决定 TxSuccess/sched 附着的字段，
  用 hptw=1 集成构建 + 真板只读 GDB 逐项读回对比：
  `our_instances_ptr`/instance q0-q4 各偏移、`lmacConfMib`、
  `trc_ctl`、`g_per_conn_trc` 句柄 11 字段、`g_ic` 模式位等——
  **所有可静态确定的 IDF 期望字段逐值对齐**；仅 `instance[8]/[11]`
  差异是同一库代码的运行时重传迁移，非初始化差异。
- 唯一动态差异 = `pmd0 nibble=4`（collision 根因，闭源 LMAC/PHY↔空口）。
  hptw 日志 2×`sched is null`、无 assoc/GOT_IP。无字段可单变量对齐。

⇒ 软件字段层面穷尽。第1-5轮所有角度（地基/OSI槽/TX链/coex/AP标志/
+0x214/运行时字段）均无 c6 特有的软件差异可修；瓶颈在闭源
LMAC/PHY↔空口（PPDU 是否辐射、AP 为何不 ACK），需 SDR 空口证据。
工程软件侧结论闭合。

**环境注记（与本次改动无关，并发会话所致）**：`/home/winger/c6/tcc/c6`
symlink 被切到 0.6.7、`build/wifi/c6os.bin/.elf` 被清理；板上仍运行
健康基线（cone0=126/tx=9/rst:c=0/apfound=1）、git 干净。未追查、未重建。

## 第4轮取证（sub-66）：TX 描述符发射参数静态清单

纯静态分析（编译器缺失、未烧板、未改码）：
- TX 描述符字段布局：rate 在 lmac+12，qidx 在 st+4；PLCP 寄存器
  `base-q*0x4C`（0x600342F8/2FC/310/314/318），TXQ enable 在
  `0x60033D08-q*8` bit30/31。
- IDF AUTH 期望：rate=0x00(1M_L)、PLCP SIGNAL=0x0B<<6、LENGTH=30、
  HT bit25=0、有效功率 20dBm(0x50)。早期 desc+12=6 是体长误当速率，已纠正。
- **源码级唯一差异**：c6 端口 `S3_SET_TXPOWER`（BASE_CDEFS 默认启用）
  显式调 `esp_wifi_set_max_tx_power(80)`，IDF 靠默认——有效值相同、调用
  路径不同，列环境恢复后优先复核项。速率/天线无差异。
- 产物 `/tmp/p4-txdesc-checklist.md`（166 行，14 项 GDB 只读对比清单）。
- 限制：c6 ELF 被并发会话清理，无法反汇编 c6 侧。

## 环境阻塞（第4轮末，如实记录，已停止追查）
- 并发会话破坏构建环境：`/home/winger/c6/tcc/c6` symlink 一度被删；
  `build/wifi/tls/` 中间产物被清理；c6 ELF/bin 被删除。
- 尝试恢复：symlink 复原到 `~/.local/bin/c6`（0.6.7）；手动用完整文件名
  `-o .../types.c` 可生成 c99 文件（11/11），但 Makefile 规则使用
  `-o $(TLS_DIR)/c99/`（目录形式），环境中所有 c6c 变体（0.6.6/0.6.7）
  均报「无法写出目录」，make 先删目标再生成失败 ⇒ 基线无法重建。
- 板上仍运行健康基线（cone0=126/tx=9/rst:c=0/apfound=1）、git 干净。
- 按收工纪律「既有失败记一行就走」，停止环境追查；symlink 已复原。
  后续需用户/维护者修复构建环境（让 c6c 支持目录输出，或改 Makefile
  生成规则为完整文件名）后才能继续真板验证。

## 第5阶段：构建链迁移到 c6c `--emit-ctu`（已解除上节的环境阻塞）

上节结论是"c6c 不支持 `-o 目录/`"。本轮把这条链彻底打通，**不再用 tcc
的 C99 后端**（它产出的是 native VM 代码：`uint64_t` 调用约定、`s_` 前缀
符号、x86_64 asm 块，与 32 位 xtensa 根本 ABI 不兼容）。

### 编译器侧（/home/winger/c6，c6c 0.6.7，7 项修复）
1. `-o <目录>/` 对 `-c` / `--emit-c` / `--emit-llvm` / `-S` 全部支持（原先只有
   `--emit-ctu` 有目录展开）。
2. `--emit-c -c` 无 main 时不再段错误（`pa_finish()` 无条件解引用 `PA_MAIN`）。
3. ctu 输出不再残留 `__c6_module_decl("…");`（gcc 报 expected declaration）。
4. ctu 剥掉顶层 `test "…" { … }` 块（行号用空行补齐），避免 test 代码进镜像。
5. ctu 按 TU 做 include-once（同一个 `.c6` 被多次 import 不再重复展开：
   353 条重复定义、`enum Limits` 出现 14 次的根因）。
6. ctu 给深度 0 的 `struct/union X {…}` 补 `typedef struct X X;`（271 条错）；
   若 TU 里已有同名函数则跳过（`struct stat` vs `int stat()`）。
7. ctu 下降 UFCS：`r.next_u64()` → `next_u64(&r, …)`、`s->th.update(x)` →
   `update(&s->th, x)`；同名方法挂在不同类型上时按接收者类型限定链接名
   （`Sha256__init` / `AesGcm__init` …），enum 按文件区域加前缀避免撞名。

### 工程侧（rtos-c6）
- `Makefile`：`C6_EMIT_C ?= --emit-ctu`，`S3_C_RULE` 与 TLS 规则改为
  "c6c 生成 C → xtensa-gcc 编 `.o`"两段式；生成的 C 一律 `-std=gnu17`
  （ctu 会产出 `typedef int bool;`，C23 里 `bool` 是关键字）。
- `stdovr/` 覆盖层：c6 的切片类型 `T[:]`、`int!error`/`boom()` 在 ctu 里
  没有对应 C 形态，用同签名覆盖件绕开（`shuffle_int`、`sha1_hex`、
  `hmac_sha1_hex`、去掉 `boom` 的 `err.c6`）。
- `net/rsa_verify.c6` 的 `der_len` 改名 `rsa_der_len`（与 cert_parse 内联后撞名）。

### 里程碑
- **kernel 12/12 TU + TLS 12/12 TU 在 ctu 下 xtensa-gcc 零错误**
  （TLS 错误数 990 → 148 → 28 → 0）。
- 链接期取证（sub-80）：`multiple definition` 0 条、`undefined reference`
  17 条（8 个符号），全部来自 `port/s3/c6_https_demo.c` 的 extern 仍写老
  tcc 的模块修饰名 `net__tls12_hs__tls12_*`，而 ctu 产出裸 C ABI 名。
- 用"补 tls12_hs.o + 改名对齐 + 单成员归档"的临时手段已产出
  `c6os.bin` 717568 B、`chkimg: OK`，证明整链可行。

### 两个已定位的收尾修（进行中）
1. **C6CC 调用路径**：`C6CC ?= $(C6_ROOT)/tcc/c6`（符号链接）会让 c6c 按
   argv[0] 把 `tcc/include`（老 tcc 头）当自带头，进而内联宿主
   `/usr/include`，xtensa-gcc 报 4 条 `typedef float _Float32;` 类型错。
   实测：经符号链接调用 → 生成 C 含 67 处 `/usr/include`、4 错；用
   `~/.local/bin/c6c` 直接调用 → 0 处、0 错。修法：`C6CC` 改安装路径，
   并去掉 c6c 命令行上的 `-B $(C6_ROOT)/tcc`（对 c6c 它只是加头搜索路径）。
2. **demo 符号名**：`c6_https_demo.c` 的 8 个 extern 去掉
   `net__tls12_hs__` 前缀，对齐 ctu 裸名。

### 遗留（非当前阻塞）
- TLS 12 个对象共 93 个全局符号，71 个跨对象重复（import 是文本内联，
  各 TU 都带被导入模块的完整定义）。当前链接只拉 `tls12_hs.o` 一个成员
  所以 0 冲突，但 `--whole-archive` 或多成员引用会炸。彻底修法：ctu 把
  **非主 TU 区域**里的函数/文件级变量定义加 `static`（kernel 侧已是此行为）。

## 第6阶段：c6c 迁移暴露的两类 ABI 缺陷（已修）与遗留

迁移把所有 c6 源码改由 gcc 编译后，**ABI 组合的选择重新变成关键**。真板对照实验
（同一源码树、同一套 windowed 闭源库）：

| 配置 | 结果 |
|---|---|
| `S3_ABI=windowed` + `-DS3_ONE_ABI`（c6c/gcc） | `M5 tasks ok, starting scheduler` 后立刻 `_vec_default`，循环复位 |
| `S3_ABI=call0` + `-DS3_ONE_ABI` | 更早失败：M1 icache 就窗口损坏（call0 直调 windowed `s3_win_config_icache_mode`） |
| `S3_ABI=call0` + **无** `S3_ONE_ABI` | **不再复位**：M1→M5→`[wifimain]`→PHY 校准 rc=0→WiFi init |

结论：**ctu 生成的代码无罪**；复位源于 windowed 内核与现有 `irq.S/ctx.S` call0
窗口胶水不匹配。可工作的组合是"**内核查 `-mabi=call0`，端口层 windowed**"，这也是
Makefile 的默认设计（`S3_ABI ?= call0`、`S3_SHIM_ABI ?= windowed`、`S3_LIBC_RENAME`
与 `w2c.S` 桥都是为此存在）；`S3_ONE_ABI`（"全 windowed"）在 c6c 下不成立。

### 缺陷一：跨 ABI 直调（29 处，已修，`d2b8032`）
windowed 端口层直接 `call8`/`l32r+callx8` 调 kernel（call0）符号。真板症状：
`osi_task_create` 的 `callx8` 返回地址变成 CALLINC 编码值 ⇒ `cause=0x14
InstrFetchProhibited`。修法：按既有 `W2C` 模式补 12 个桥，85 行调用改走桥。
**审计**：per-object 与链接后 ELF 双向复扫（221 个 call0 函数 / 3505 个 windowed
函数）残留 0/0。

### 缺陷二：`retw.n` 窗口欠载非法指令（已修，`51b4562`）
`retw.n` 不检查窗口欠载，调用者窗口已被 spill 时执行即 `cause=0` IllegalInstruction
（真板 `pc=s3_ets_timer_dispatch+0xba`）。**重要更正**：`-Wa,--no-transform` 只对
汇编有效，Xtensa GCC 在 `-Os` 下自己直出 `retw.n`；必须靠手写汇编或显式
`__asm__("retw")` 收尾。修法：新建 `port/s3/wifi_win2.c`（宽 retw 单元）搬入
`s3_ets_timer_dispatch` / `s3_timer_dispatch_guarded`，`win_bridge.S` 新增
`s3_win_call_timer_dispatch`（存 a0/a12..a15/PS → 开 PS.WOE → `l32r a8`+`callx8`
→ 恢复 → `ret`），`console.c` 改走它（原先 `jx a9` 尾跳进 windowed 函数，a0 无窗口
标签 ⇒ 立刻 exccause=0）。

### 遗留（进行中）
- `a1=0xffffff60` 坏 sp 进入 `s3_w2c_current_task`（`epc1=+0x3`，即 `entry` 后第一条
  `s32i a0,a1,16`），调用点在 `osi_queue_recv_body` 的 RTC 环形诊断里 ⇒ 该函数也需
  搬进宽 retw 单元并改走正确窗口桥。
- 反向审计（call0 → windowed 的 `jx`/`callx0`/`callx8` 直调点）尚未系统化。
- 深调用链发生窗口溢出时，新桥是否缺 `s3_call_windowed1` 那套帧链
  （`[sp-12]=旧 sp`、`a9=sp`）待确认。
