> **已归档（2026-12-07）**：本文件描述的是O(1) 调度 + 微秒级延迟的施工清单，现行文档是 [docs/design/rt-o1-latency.md](../design/rt-o1-latency.md)。

# O(1) 调度 + 微秒级延迟：施工清单

> 配套设计：[rt-o1-latency.md](../design/rt-o1-latency.md) · 评审：[rt-o1-latency-review.md](rt-o1-latency-review.md)
> 状态列：`待开始` / `进行中` / `完成` / `阻塞` / `不做`
> 规则：每个 P1-x 完成即回填验收命令与实测数字；P1 未全绿不宣称「微秒级硬实时」。

---

## P0 设计与评审

| 编号 | 任务 | 产出 | 验收 | 状态 |
|---|---|---|---|---|
| P0-1 | 现状测量与缺口清单 | 设计文档 §3（代码事实 + 实测事实 + 7 条缺口） | 每条缺口有 file:line 或实测数字支撑 | 完成 |
| P0-2 | 详细设计 | `docs/design/rt-o1-latency.md` | 数据结构/不变量/状态机/预算/验收齐全 | 完成 |
| P0-3 | 独立评审 | `docs/archive/rt-o1-latency-review.md` | 至少 3 条阻塞性问题有明确处置 | 进行中 |
| P0-4 | 评审意见回填设计 | 设计文档 §9 + 修订记录 | 阻塞性问题全部「已改」或「明确不做」 | 待开始 |

---

## P1 施工（本轮执行，host/risc6/x86 可验证）

### P1-1 配置与数据结构

| 项 | 内容 | 验收 |
|---|---|---|
| P1-1.1 | `include/c6os/config.h` 增加 `C6OS_READY_QUEUE`（默认 1）、`C6OS_PREEMPT_ON_UNLOCK`（默认 1）、`C6OS_TICK_SPLIT`（默认 0）、`C6OS_RT_STATS`（默认 1） | 宏全部有 `#ifndef` 保护，旧配置可关回 |
| P1-1.2 | `OsTask` 增加 `ready_next/ready_prev/ready_on/ready_at` | 体积增量 ≤ 24B/任务；port 不读 TCB |
| P1-1.3 | `kernel/task.c6` 增加每核 `g_ready_bits/head/tail/need_resched` | 常量表与队列初始化为 0；`os_task_start` 前为空 |
| 验收 | `make check-host` 编译通过（旧测试不改也过） | 编译 + 旧用例全绿 |

### P1-2 就绪队列原语

| 功能 | 要求 | 验收 |
|---|---|---|
| `rq_insert(t)` | 尾插；置位图；重复插入只生效一次 | 单元用例覆盖「重复入队不重复链接」 |
| `rq_remove(t)` | 用 prev/next 摘链；清位图；`ready_on=0` | 头/中/尾三种位置各一个用例 |
| `rq_rotate(t)` | 队头挪队尾；单节点不动 | `t_o1` 断言顺序 |
| `rq_head(core, p)` | 返回队头；空返回 0 | 边界用例 |
| `rq_reprio(t, p)` | 摘除 → 改 prio → 插新队列**队头** | `t_pi_chain` 扩展用例 |
| `rq_pick(core)` | 位图 + ctz；不遍历任务表 | `OS_RT_PICK_SCAN == 0` |

### P1-3 状态迁移改造

逐个函数改造并补测试，**每个函数都必须维护 I1–I6**：

| 编号 | 函数 | 动作 | 验收 |
|---|---|---|---|
| P1-3.1 | `make_ready` | `state` + `rq_insert` + `ready_at` + `need_resched` 判定 | `t_sched` / `t_task` |
| P1-3.2 | `unblock` | 清超时 → `make_ready` | `t_timeout` / `t_join` |
| P1-3.3 | `os_task_block_prepare` | `state=BLOCKED` 前 `rq_remove` | `t_ipc` / `t_queue` |
| P1-3.4 | `os_sched_preempt_ctx` | 只 pick；选中非当前才改 state/g_cur；结算 wake | `t_preempt_sim` |
| P1-3.5 | 主循环 `os_task_start_core` | 顶部 `rq_pick`；切回后不再 `make_ready`（已在队列里）；DEAD 时摘除 | `t_sched` |
| P1-3.6 | `os_task_yield` / `_force` | `rq_rotate` + `need_resched` + `port_task_yield` | `t_sched` 顺序 ABab |
| P1-3.7 | `os_task_suspend` | READY/RUNNING 都 `rq_remove` | `t_suspend` |
| P1-3.8 | `os_task_resume` | 计数归零时 `rq_insert` | `t_suspend` |
| P1-3.9 | `os_task_delete` | 非当前任务先 `rq_remove` 再释放；当前任务自删除走 `yield` | `t_task2` |
| P1-3.10 | `os_task_set_core` | RUNNING 任务跨核时先摘再插 | 新增用例（单核路径保持） |
| P1-3.11 | `os_task_boost/restore/set_prio` | `rq_reprio`；当前任务置 `need_resched` | `t_prio` / `t_prio32` / `t_pi_chain` |
| P1-3.12 | `os_core_ready` | 位图 popcount | `t_task` 打印一致 |
| P1-3.13 | 删除 `g_rr_arr` 与旧 `sched_pick` 分支 | 不再有 `% C6OS_MAX_TASKS` 的调度循环 | `grep -n "g_rr\|% (u32)C6OS_MAX_TASKS" kernel/task.c6` 无调度命中 |

**P1-3 验收**：`make check-host` 全部用例（含 `t_stress` 1e6 次切换）通过；
`t_race` / `t_consistency` 不退化。

### P1-4 时间片

| 项 | 内容 | 验收 |
|---|---|---|
| P1-4.1 | tick 里递减 `slice`；到期且同队列 >1 时 rotate + `need_resched` | `t_timeslice` |
| P1-4.2 | 切入选中任务时重置 `slice` | `t_timeslice` 打印切换次数 |
| P1-4.3 | 队列只有 1 个节点时不 rotate、不置标志 | 空切换计数为 0 |

### P1-5 立即抢占

| 项 | 内容 | 验收 |
|---|---|---|
| P1-5.1 | `need_resched` 只在「被唤醒 prio < 当前 prio」时置位 | `t_latency` 高优先级先跑 |
| P1-5.2 | `os_obj_unlock` 在恢复中断后按安全条件切换 | 高优先级任务在 post 返回前运行 |
| P1-5.3 | 安全条件：`!in_isr && sched_lock==0 && cur RUNNING && irq state==0` | 在 ISR 里 post 不切换（`t_isr`） |
| P1-5.4 | `C6OS_PREEMPT_ON_UNLOCK=0` 可回退旧行为 | 单独编译一次验证 |

### P1-6 RT 统计

| 编号 | 指标 | 打点 | 验收 |
|---|---|---|---|
| P1-6.1 | `PICK_MAX` / `PICK_SCAN` | `sched_pick` 入口/出口 | `t_o1` 打印并断言 scan==0 |
| P1-6.2 | `SWITCH_MAX` | 切换函数 | `t_rt` 可读 |
| P1-6.3 | `WAKE_MAX/LAST` | `make_ready` 时间戳；切入选中的时候结算 | `t_latency` 高优先级 wake < 预算 |
| P1-6.4 | `IRQOFF_MAX/LAST` | `os_obj_lock` 最外层 | `t_latency` 4B < 4KB 的 1/10 |
| P1-6.5 | `TICK_MAX/LAST` | `os_sched_tick` | `t_rt` 打印 |
| P1-6.6 | `os_rt_reset/enable/stat` API | `include/c6os/rt.h` + `kernel/task.c6` | host 编译、risc6 可用 |
| P1-6.7 | `C6OS_RT_STATS=0` 零开销 | 宏编译掉 | 单独编译一次，体积不增 |

### P1-7 关中断收敛

| 项 | 内容 | 验收 |
|---|---|---|
| P1-7.1 | 队列 `item_size==8` 快路径；`<=16` 用 4 次字 copy | `t_queue` 数据一致 |
| P1-7.2 | 文档写明 4KB copy 队列不进实时路径 | 设计文档 §6.2 |
| P1-7.3 | `IRQOFF_MAX` 在 4B 与 4KB 两条路径下都有数字 | `t_latency` 输出 |

### P1-8 下半部机制（默认关）

| 项 | 内容 | 验收 |
|---|---|---|
| P1-8.1 | `os_bh_raise/pending/run` + `OS_BH_TIMEOUT/TIMER` | 编译通过 |
| P1-8.2 | `C6OS_TICK_SPLIT=1` 时 tick 只计数+置位，超时/定时器在 `os_bh_run` | `t_tick` 在 split=1 下 PASS |
| P1-8.3 | `os_bh_run` 调用点：调度主循环、idle、阻塞返回前 | `t_timeout` split=1 PASS |
| P1-8.4 | split=0 时行为与今天逐字节一致 | 默认构建全绿 |

### P1-9 测试与构建

| 编号 | 产出 | 验收命令 |
|---|---|---|
| P1-9.1 | `tests/t_o1.c6` | `make o1-host && ./build/host/t_o1` 输出 `PASS: o1` |
| P1-9.2 | `tests/t_timeslice.c6` | `make timeslice-host && ./build/host/t_timeslice` |
| P1-9.3 | `tests/t_latency.c6` | `make latency-host && ./build/host/t_latency` |
| P1-9.4 | `Makefile`：三个 host 目标 + `check-host` 挂载 | `make check-host` 全绿 |
| P1-9.5 | `rv32bare-o1` / `run-rv32bare-o1` | `$(RISC6) --bare ...` 输出 `PASS: risc6 o1` |
| P1-9.6 | `x86-rtlat` / `run-x86-rtlat` | qemu 串口输出统计与 `PASS: x86 rtlat` |
| P1-9.7 | `make s3` 编译通过（不烧板） | 产物 `build/s3/c6os.bin` 生成 |

### P1-10 文档与提交

| 项 | 内容 | 状态 |
|---|---|---|
| P1-10.1 | `architecture.md` §4 改成「位图 + 每优先级 FIFO + 时间片」事实 | 待开始 |
| P1-10.2 | `perf.md` 增补本轮 host/x86/risc6 实测与口径 | 待开始 |
| P1-10.3 | `liteos-comparison.md` §5 调度器一行改事实 | 待开始 |
| P1-10.4 | 一个提交：`sched: O(1) ready queue + timeslice + immediate preempt + rt stats` | 待开始 |

**P1 总验收**：P1-1..P1-10 全完成；`make check-host`、`run-rt-host`、`run-rv32bare-rt`、
`run-rv32bare-o1`、`run-x86-preempt`、`run-x86-rtlat` 全绿；`make s3` 编译通过。
**P1 不验收**：S3 真板 µs 数字、tickless、rv32bare IRQ 抢占、SMP。

---

## P2 S3 真板与中断拆分（硬件在线后执行）

| 编号 | 任务 | 具体动作 | 验收 |
|---|---|---|---|
| P2-1 | 向量入口打点 | `_vec_level1` 入口读 `CCOUNT` 存 RTC；ISR 出口再读，产出 `IRQ_ENTRY/ISR_DURATION` | 串口打印 max/P99；与 GPIO 翻转示波器结果一致 |
| P2-2 | tick top-half 瘦身 | `os_sched_tick` 只做 tick++/slice/BH 置位；超时与软定时器移到 BH | tick ISR ≤ 400 CCOUNT（不含 WiFi） |
| P2-3 | WiFi/ETS 移出 tick | `S3_ISR_DISPATCH_WIFI`、`S3_TIMER_DISPATCH_IN_ISR` 改为独立中断 + BH，tick 不再为 blob 让路 | 断网/联网两种负载下 tick max ≤ 2% |
| P2-4 | 热路径 IRAM | `rq_pick`、`os_sched_tick` top-half、切换入口 `IRAM_ATTR`；测量前后 `IRAM` 余量 | 链接脚本余量 ≥ 8KB；`IRAM` 溢出可编译期发现 |
| P2-5 | 删除 `S3_NO_PREEMPT` | 用显式切换点 spill 保证安全；回归 WiFi bring-up | `S3_NO_PREEMPT` grep 为 0；联网 + 扫描 + 传输全通过 |
| P2-6 | tickless 空闲 | idle 时停 `CCOMPARE0`；最近 deadline 重装；tick 计数补偿 | 空闲功耗下降；`os_task_delay(1)` 仍 10ms±2% |
| P2-7 | 关中断上界复测 | 4B/16B/4KB 队列、sem、mutex、PI 链各 1e5 次 | 回填设计文档 §6.2 表；max 不超预算 |
| P2-8 | 真板报告 | `perf.md` S3 表更新；标注「硬实时」措辞范围 | 评审通过 |

---

## P3 后续（不在本轮）

| 编号 | 任务 | 理由 |
|---|---|---|
| P3-1 | 等待者 O(1)：每对象等待位图 + 每优先级等待链 | `wake_first` 现在扫 16 槽，是 post 路径剩余的长尾 |
| P3-2 | SMP 实时性：PRID/S32C1I、每核 tick、跨核唤醒 | S3 双核目前未启用 |
| P3-3 | MPU/任务隔离 | 与延迟正交，是安全项 |
| P3-4 | 静态 WCET 分析（关中断路径） | 需要工具链支持；P2 先做运行时 max |

---

## 附：本轮实测记录（回填）

| 平台 | 指标 | 数值 | 命令 |
|---|---|---|---|
| host | `PICK_SCAN` | 恒 1（只读一个队头） | `./build/host/t_o1` |
| host | `PICK_MAX` / `SWITCH_MAX` / `IRQOFF_MAX` | 均 >0（断言通过；未打印绝对值） | `./build/host/t_o1` |
| host | sem wake min/avg/max | 21630 / 26398 / 96473 cycles | `make run-rt-host` |
| host | ctx switch min/avg/max | 14614 / 16298 / 80555 cycles | `make run-rt-host` |
| host | tick 处理 | 314 cycles/次 | `make run-rt-host` |
| x86 qemu | tick 测试 | PASS（未取统计） | `make run-x86-tick` |
| risc6 bare | — | 构建通过；`/home/winger/risc6/build/risc6` 本环境缺失，未运行 | `make rv32bare-tick` |
| S3 | — | 对象编译通过；链接因既有 `__real_*` WiFi 包装符号缺失失败（与本轮无关） | `make s3` |

## 附：实际交付与偏差（回填）

| 计划项 | 实际 | 说明 |
|---|---|---|
| P1-1.1 `C6OS_READY_QUEUE` 可关回 | 只接受 1（`#error`） | 旧扫描实现已删除，回滚改为 `git revert` |
| P1-1.1 `C6OS_PREEMPT_ON_UNLOCK` 默认 1 | 非 S3 默认 1，**S3 默认 0** | 评审 B4②：windowed ABI 抢占点未验证，P2 打开 |
| P1-3.12 `os_core_ready` popcount | 每核在队计数 `g_ready_total` | 位图是「每优先级一位」，popcount 数的是优先级数不是任务数 |
| P1-4 / P1-9.2 `t_timeslice.c6` | 未新建 | 时间片由 `t_preempt_sim`（SIGALRM 10ms）与 `t_sched` 间接覆盖 |
| P1-6.1 断言 `PICK_SCAN == 0` | 断言 `PICK_SCAN <= 1` | O(1) 实现会读 1 个队头；0 是自证 |
| P1-5.4 负控制 `PREEMPT_ON_UNLOCK=0` | 未做 | 列 P1 剩余；开关存在且 S3 默认关闭 |
| P1-8.3 BH 调用点 | 仅调度主循环顶部 | idle 分支 `continue` 后仍会到顶部；阻塞返回前未插入 |
| P1-9.3/9.5/9.6 `t_latency`、`rv32bare-o1`、`x86-rtlat` | 未新建 | 用 `t_o1`（不变量 + 打点）、`run-rt-host`（指标）、`run-x86-tick` 替代 |
| P1-10.3 `liteos-comparison.md` | 已改调度器一行 | 见该文件 §5 |

**未验证项**（不计入 P1 验收）：S3 真板 µs 数字、tickless、rv32bare IRQ 抢占、SMP。
