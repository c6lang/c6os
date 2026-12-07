> **已归档（2026-12-07）**：本文件描述的是O(1) 调度 + 微秒级延迟设计的评审记录，现行文档是 [docs/design/rt-o1-latency.md](../design/rt-o1-latency.md)。

# O(1) 调度 + 微秒级延迟设计评审记录

- 评审对象：[rt-o1-latency.md](../design/rt-o1-latency.md)（设计）与 [rt-o1-latency-todo.md](rt-o1-latency-todo.md)（施工清单）
- 评审方式：独立子代理只读评审（不复用设计者上下文），逐条核对 `kernel/task.c6`、
  `kernel/{sem,queue,mutex,event,timeout}.c6`、`include/c6os/*.h`、`port/{s3,x86_64,sim,rv32bare}`、
  `tests/t_{sched,prio,prio32,preempt_sim,pi_chain,rt}.c6` 与 `docs/{architecture,perf}.md`
- 结论：**go with fixes**。5 条阻塞项全部在施工中处置（其中 2 条改为「S3 默认关闭 + P2 真板验证」），
  重要项逐条处置，建议项部分采纳并列入 P1 剩余/P2。

## 1. 阻塞项（必须改）

| # | 评审意见 | 处置 | 证据 |
|---|---|---|---|
| B1 | `make_ready` 若负责入队，会被对「已在队的 RUNNING 任务」调用（yield/preempt/主循环），造成重复链入；且 `block_prepare → unblock → make_ready` 有竞态 | **已改**：`make_ready` 幂等——`ready_on != 0` 时只改 state；RUNNING 只允许 `rq_rotate_head` / `rq_reprio`，绝不再 insert；主循环切回后也不再 `make_ready` | `kernel/task.c6` `make_ready`/`rq_insert_*`/`os_task_start_core` |
| B2 | `exit/delete/delay` 只写 state 不摘链，新 pick 只读队头会选中 `ctx==0` 的 FREE 任务；`t_prio32` 二次 start 必踩 | **已改**：三处（`os_task_exit`/`os_task_delete` 自删与删他/`os_task_delay` 两个分支）先 `rq_remove` 再改 state，并在 `port_irq_save` 内完成 | 同上 |
| B3 | `set_prio/boost/restore` 直接改 `prio`，任务留在旧桶，摘链会摘错链表 | **已改**：唯一入口 `rq_reprio`（先摘 → 改 prio → 按新优先级插队头），三个 API 全部走它 | 同上 |
| B4 | `os_obj_unlock` 无条件 yield 不安全：①非 S3 全局锁无嵌套计数；②S3 上切换点落在 windowed flash 代码，绕过 w2c.S 窗口溢出 → 窗口轮转错乱 | **部分修**：①新增 `g_obj_depth[core]`，只在最外层 unlock（depth 归 0）抢占；②**S3 默认 `C6OS_PREEMPT_ON_UNLOCK=0`**（`include/c6os/config.h`），真板验证窗口溢出后才在 P2 打开 | `config.h`、`kernel/task.c6` `os_obj_lock/unlock` |
| B5 | 就绪队列无锁，suspend/resume/set_prio/boost/delete 与 `unblock` 竞态，指针撕裂毁链 | **已改**：上述路径全部在 `port_irq_save/restore` 内改队列（`os_task_delete` 自删分支只保护「摘链 + 改 state」，yield 在恢复中断后） | 同上 |

## 2. 重要项

| 项 | 评审意见 | 处置 |
|---|---|---|
| 跨核搬家 | `set_core` 允许 RUNNING 直接改核会脱离两侧队列 | 已改：先 `rq_remove`，改 core 后 `rq_insert_front`（RUNNING 回队头）；READY/BLOCKED 仍拒绝搬家 |
| resume | 只改 state 不入队 | 已改：走 `make_ready`（幂等） |
| `need_resched` | 无消费点会空切 | 已在 `os_sched_preempt_ctx` 与 `sched_maybe_preempt` 清零；`make_ready`/`rq_reprio` 置位 |
| create 唤醒更高优先级 | 不置位 | 已由 `make_ready` 统一置位 |
| 时间片 × tick-defer | S3 下一次 `s3_tick_consume` 连调 8 次 tick，slice 掉 8；rotate 后 RUNNING 暂不在队头破坏 I2 | 已缓解：只有 `ready_next != 0`（队列长度 >1）才 rotate；第二次 rotate 因「current 已非队头」自动 no-op；RUNNING 非队头的窗口内 `sched_pick` 仍取新队头，语义正确。**真板行为列 P2 复测** |
| 度量单位 | x86 的 `port_cycles()` 是已标定 ns，不是 TSC；`to_lock` 绕过 `os_obj_lock`，唤醒路径关中断未计入 | 文档已改为「port_cycles 原始计数 + 各 port 口径说明」（§2、§7.3）；`to_lock` 盲区记入 P2 |
| `PICK_SCAN` 自证 | 恒 0 无信息量 | 已改为「本次 pick 读过的队头数」，O(1) 实现恒为 1；`t_o1` 断言 `≤ 1`，并把它定位成**上界**而非性能证明 |
| c6 约束 | 全仓无 2D 数组、`&g_tasks[i]` 取址曾被记为不可靠 | 已用 2D 静态数组 + 指针队列；S3 交叉编译通过（`make s3` 对象全部生成）。真板取址一致性列 P2 验证 |
| 文档事实错 | `architecture.md` 章号、`liteos-comparison.md:105` 的 clz/ready[32] 环不存在 | 已按实现改写 `architecture.md` 调度章节；比较表行同步 |

## 3. 建议项

| 建议 | 处置 |
|---|---|
| ① debug 下每次 `rq_*` 后校验 I1–I6 | 未做（c6 无断言框架，开销大）。用 `t_o1` 的黑盒断言替代：FIFO 顺序、`os_core_ready` 计数、suspend 摘队/resume 入队、RT 打点 |
| ② `Σpopcount(bits) == #(READY+RUNNING)`、结束时队列为空 | 已做：`g_ready_total` 精确计数，`t_o1` 起止断言 3 → 0、1 → 0 |
| ③ `objdump` 断言 `sched_pick` 无后向跳转 | 未做：跨 4 个架构/编译器不可移植。改为常量级实现 + `PICK_SCAN ≤ 1` |
| ④ 负控制：`C6OS_PREEMPT_ON_UNLOCK=0` 时 wake 用例必须失败 | 未做，列 P1 剩余（host 可加一条 `make test-preempt-off`） |
| ⑤ ticker 驱动的时间片用例 | `t_preempt_sim`（SIGALRM 10ms）已覆盖两个同优先级任务都被抢占；跨 tick 的 `switch_in` 次数差未专门断言，列 P1 剩余 |
| 删掉所有「S3 口径」的 P1 预算承诺，标 P2/未验证 | 已改：§2.1 明确「预算不是承诺」、S3 数字标为 P2 待回填；§6.5 与 §2.1 的 tick 抖动口径统一为 p99 ≤ 100µs（= 10ms 的 1%） |

## 4. 验证结果（施工后）

| 目标 | 命令 | 结果 |
|---|---|---|
| host 全量 | 41 个 `build/host/t_*` 逐个跑 | **41/41 PASS**（含 `t_o1`、`t_preempt_sim`；后者此前因 tick 不推进而挂死，本轮修复后 PASS） |
| host RT 指标 | `make run-rt-host` | sem wake min/avg/max = 21630/26398/96473，ctx switch = 14614/16298/80555，tick cost 314（port_cycles） |
| x86 真 IRQ | `make run-x86-tick` | PASS: x86 tick |
| x86 抢占构建 | `make run-x86-preempt` | **既有失败**：`linux/fs.c` 缺 `OS_MAX_FILES`/`os_str_cpy`/`g_vpath`，与本轮改动无关 |
| rv32 / rv32bare | `make rv32`、`make rv32bare-tick` | 构建通过；运行需 `/home/winger/risc6/build/risc6`，本环境缺失 |
| S3 | `make s3` | 全部对象编译通过；链接因既有 `__real_*` WiFi 包装符号缺失失败（与本轮无关） |

## 5. 遗留（不计入 P1 验收）

1. S3 windowed ABI 下的抢占点验证（B4②）——需真板，默认开关已关。
2. `timeout.c6` 的 `to_lock` 绕过 `os_obj_lock`，`IRQOFF_MAX` 不含该段。
3. `ready_at` 在「唤醒后未运行又被唤醒」时会被覆盖；ISR/任务两种 wake 预算共用一个 `WAKE_MAX`。
4. rv32bare 无 IRQ 返回抢占；SMP 实时性未验证。
