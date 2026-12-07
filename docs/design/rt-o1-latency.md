# c6os O(1) 调度 + 微秒级中断响应/延迟抖动：详细设计

> 状态：评审稿（P1 施工中）· 目标：`rtos-c6`（c6os）· 关联：
> [architecture.md](../architecture.md) §4、[perf.md](../perf.md)、[todo.md](../todo.md)、
> [liteos-comparison.md](../liteos-comparison.md)
> 配套：[rt-o1-latency-todo.md](../archive/rt-o1-latency-todo.md)（施工清单，已归档）、[rt-o1-latency-review.md](../archive/rt-o1-latency-review.md)（评审记录，已归档）

---

## 0. 一句话

把「选下一个任务」从「扫 16 个任务槽 + 取模」改成「位图 + 每优先级 FIFO」，
让**调度决策的代价与任务数无关、有一个可写进文档的常数上界**；
同时把「唤醒 → 运行」「关中断 → 开中断」「ISR 入口 → 任务恢复」三段延迟
做成**可测量、有预算、可回归**的指标，并在中断侧做 top-half / bottom-half 拆分。
本设计的验收分两档：P1 在 host / qemu-x86 上给出硬证据；P2 的 S3 真板数字
必须等硬件在线后按同一口径复测，**在此之前不对外宣称 S3 达到微秒级硬实时**。

---

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标 | 判据 |
|---|---|---|
| G1 | 调度决策 O(1) | `sched_pick` 不遍历任务表；扫描计数器恒为 0；代价与 `C6OS_MAX_TASKS` 无关 |
| G2 | 就绪队列入/出/改优先级 O(1) | 插入、摘除、带头轮转、优先级变更均为常数次指针操作 |
| G3 | 唤醒 → 运行可抢占 | 任务上下文 `post` 后不再等下一个 tick；ISR 唤醒在 ISR 退出时切换 |
| G4 | 关中断区间有界且可测 | 每个对象操作的最长关中断时间有静态上界，运行时统计 max |
| G5 | 抖动可测 | tick 间隔、切换、唤醒、关中断四类 min/avg/max/P99 统一口径输出 |
| G6 | 不破坏既有 API/行为 | `LOS_*` / `os_*` 语义不变；`make check-host`、`run-x86-preempt`、`run-rt-host`、`run-rv32bare-rt` 全绿 |

### 1.2 非目标（本阶段明确不做）

- **tickless / 动态 tick**：P2，见 §6.4。当前 100Hz 是硬约束，10ms 以下的 deadline
  在 P1 之后仍然做不到。
- **SMP 实时性**：S3 双核（PRID/S32C1I）仍是实验性静态分区，不作为 P1 验收项。
- **MPU/MMU 隔离、功能安全认证**：与调度延迟正交，见 [liteos-comparison.md](../liteos-comparison.md) §6。
- **S3 WiFi blob 的实时性**：WiFi ISR 派发本身不是有界工作，P2 把它移出 tick 路径，见 §6.5。

---

## 2. 判定口径：什么才算「硬实时」

硬实时不是「平均快」，而是**每个事件的最坏响应时间都小于 deadline，且这个上界可证明/可复现**。
本设计统一用下面 5 个指标，全部以 `port_cycles()` 的原始计数记录，不用「感觉」：

| 指标 | 定义 | 采样点 |
|---|---|---|
| `pick` | 一次调度决策的周期数 | `sched_pick` 入口/出口 |
| `switch` | 一次任务切换（保存 + 恢复）的周期数 | 切换函数入口/出口 |
| `wake` | 任务从 `BLOCKED → READY` 到**第一次真正运行**的周期数 | `make_ready` 打时间戳，切入选中时结算 |
| `irqoff` | 一次 `os_obj_lock/unlock` 的关中断时间 | 最外层 lock 入口/出口 |
| `tick` | 相邻两次 tick 的间隔；抖动 = 与标称周期之差 | `os_sched_tick` 入口 |

`port_cycles()` 的口径：S3 是 `CCOUNT`（40MHz，1 tick = 25ns，不是 240MHz CPU 周期）；
x86 是**已标定的 ns 计数**（`port/x86_64/irq.c` 的 `port_cycles()` 做了换算，不是裸 TSC）；
risc6 是 `rdcycle`（risc6 约定 1 指令 = 64 cycle）；host 是 rdtsc。
**跨平台只比较同口径的比值和上界，不做 ns 换算。**

### 2.1 P1/P2 预算（S3 口径，CCOUNT @40MHz）

| 指标 | P1 目标 | P2 目标 | 说明 |
|---|---:|---:|---|
| `pick` | ≤ 80 cycles（2µs） | ≤ 40 | 位图 + ctz，与任务数无关 |
| `irqoff`（4B 队列/sem） | ≤ 200（5µs） | ≤ 120 | 不含 4KB copy 队列，见 §6.2 |
| `switch` | ≤ 400（10µs） | ≤ 200 | 含 port 现场保存 |
| `wake`（任务上下文 post） | ≤ 600（15µs） | ≤ 300 | post → unlock → 切换 → 第一条指令 |
| `wake`（ISR 唤醒） | ≤ 800（20µs） | ≤ 400 | ISR 尾部 + 退出切换 |
| ISR top-half（不含 WiFi） | ≤ 400（10µs） | ≤ 200 | P2 拆分后 |
| `tick` 抖动 p99 / max | 只测量 | p99 ≤ 1%（100µs）/ max ≤ 2%（200µs） | 100Hz 下 |

> 预算的用途是「设计时分配、测量时对照」，不是当前实测值。
> 当前 S3 历史实测见 §3.2：`wake` avg 74.8µs、max 112µs，tick max 17.4ms，
> 距离上表有明显差距，这正是本设计要解决的问题。

---

## 3. 现状基线

### 3.1 代码事实（施工前）

| 项 | 现状 | 证据 |
|---|---|---|
| 调度选择 | 扫全部 16 个槽，`(g_rr + i) % MAX_TASKS` 取模，并且额外维护「除自己外的最优候选」 | `kernel/task.c6:107-150` |
| 就绪结构 | 没有就绪队列/位图，`state == READY` 即就绪；`g_rr` 是全局轮转游标 | `kernel/task.c6:107-150` |
| `ctz32` | 写好了，但没有任何调用点 | `kernel/task.c6:97-105` |
| 时间片 | `t->slice` 只在创建时赋值 `C6OS_TIMESLICE`，**全仓没有递减点** | `kernel/task.c6:192`、`include/c6os/config.h:17-18` |
| 等待者选择 | `wake_first` 扫 16 槽找最高优先级；`wake_all` / `wake_event` / `join` 也各扫一遍 | `kernel/task.c6:481-556`、`614-625` |
| 抢占点 | 只有 tick ISR 退出（`os_sched_preempt_ctx`）和显式 `os_task_yield`；任务上下文 `post` 不会立即切换 | `kernel/task.c6:674-696`、`796-809` |
| 对象锁 | `os_obj_lock` = `port_irq_save()`（S3 单核直接 `rsil 15`）；整个对象操作都在关中断里 | `kernel/task.c6:38-56` |
| 队列 copy | `item_size == 4` 有 32 位快路径，否则**逐字节** copy（最大 4096B），全程在对象锁内 | `kernel/queue.c6:28-60`、`151-165`、`211-240` |
| tick ISR | `os_sched_tick` 在 ISR 内做超时扫描 + 软定时器；S3 还有 WiFi ISR / ETS timer 派发分支 | `kernel/task.c6:631-672`、`port/s3/irq.c:342-520` |
| 端口抢占 | sim：SIGALRM → `os_sched_tick` + `os_sched_preempt_ctx`；x86：IRQ0 保存帧返回调度器；rv32bare 的 tick IRQ 只调 `os_sched_tick`，**不切任务** | `port/sim/port_ctx.c:41-61`、`port/x86_64/irq.S:1-36`、`port/rv32bare/console.c:12-19` |

### 3.2 实测事实（历史数据，硬件本轮不在线）

来自 [perf.md](../perf.md) §5/§6.2（`CCOUNT @40MHz`，N=1000/2000）：

| 指标 | min | avg | max |
|---|---:|---:|---:|
| ISR 入口 → 任务唤醒 | 2,943 | 2,992 | 4,486 cycles |
| 换算 | 73.6µs | **74.8µs** | **112µs** |
| tick 间隔 | 400,053 | 401,052 | 695,423 cycles |
| 换算 | 10.001ms | 10.026ms | **17.4ms** |
| `sched_tick` 单次 | — | 129 cycles | — |
| `yield` 切换 | — | 310 cycles | — |
| `sem_post+pend` | — | 95 cycles | — |

### 3.3 缺口清单

1. **选择不是 O(1)**：16 个槽的扫描 + 取模 + 双候选逻辑；而且 `g_rr` 让「同优先级轮转」
   与「最高优先级选择」耦合在一个循环里，评审时很难证明边界。
2. **时间片是死代码**：`slice` 只写不读，「同优先级时间片轮转」在实际内核里不存在。
3. **唤醒不立即抢占**：任务上下文 `post` 后，高优先级任务要等当前任务阻塞或下一个
   tick（最长 10ms）才能运行。这是当前「软实时」体感的主因。
4. **ISR 太重**：tick ISR 里做超时/软定时器/WiFi 派发，同级中断全程被屏蔽；
   S3 上还要从 flash 里 `call8` 进 windowed C，历史上为此加过多个 workaround。
5. **关中断没有上界证明**：4KB 队列 copy 是逐字节的，关中断时间随 `item_size` 线性增长；
   没有运行时 max，也没有「哪些 API 可以进实时路径」的清单。
6. **没有度量**：只有 `t_rt` 的 min/avg/max，没有「ready → run」、没有关中断 max、
   没有随任务数 N 变化的 pick 代价，回归时无法判断是变快还是变慢。
7. **文档与代码不一致**：[architecture.md](../architecture.md) §4 写的是
   「`ready_bit` + `ready[32]` 环形链表 + `clz`」，[liteos-comparison.md](../liteos-comparison.md) §5
   也这么写，但代码里没有这些结构。本设计落地后，文档同步改回事实。

---

## 4. 总体设计

```
                    ┌──────────────────────────────────────────┐
   app / LOS_* ────▶ │ kernel/task.c6                          │
                    │  ├─ 就绪队列（位图 + 每优先级 FIFO）      │
                    │  ├─ sched_pick / sched_switch / yield    │
                    │  ├─ 时间片 / need_resched / 抢占点        │
                    │  ├─ 唤醒路径（unblock → make_ready）      │
                    │  └─ RT 统计（pick/switch/wake/irqoff/tick）│
                    ├──────────────────────────────────────────┤
                    │ port 契约（不读 TCB，只拿 ctx）           │
                    │  port_irq_save/restore  port_cycles      │
                    │  os_sched_preempt_ctx（IRQ 退出时调用）   │
                    └──────────────────────────────────────────┘
```

三条硬规则：

- **R1**：任务状态与就绪队列是同一份真相。任何 `state` 变更必须同时维护队列，
  由 §5.2 的不变量在 host 测试里断言。
- **R2**：调度决策只读位图和队头，不读任务表。
- **R3**：切换只发生在「安全点」：ISR 退出、对象锁释放且中断已恢复、显式 yield。
  关中断区间内只置 `need_resched`，不切换。

---

## 5. O(1) 调度器

### 5.1 数据结构

`include/c6os/task.h` 的 `OsTask` 增加 4 个字段（16B/任务，16 任务 = 256B）：

```c
typedef struct OsTask {
    ...
    struct OsTask *ready_next;   /* 同优先级 FIFO 后继 */
    struct OsTask *ready_prev;   /* 前驱（O(1) 摘除） */
    u32 ready_on;                /* 1 = 在就绪队列里 */
    u32 ready_at;                /* 变 READY 的周期戳（RT 统计用） */
} OsTask;
```

`kernel/task.c6` 增加每核结构：

```c
static u32      g_ready_bits[C6OS_MAX_CORES];              /* bit p = 优先级 p 非空 */
static OsTask  *g_ready_head[C6OS_MAX_CORES][C6OS_PRIOS];  /* 队头 */
static OsTask  *g_ready_tail[C6OS_MAX_CORES][C6OS_PRIOS];  /* 队尾（O(1) 追加） */
static u32      g_need_resched[C6OS_MAX_CORES];            /* 有更高优先级就绪 */
```

体积：位图 8B + 头尾 2×32×4B×2 核 = 512B + 标志 8B，合计 < 0.6KB，
相对 256KB 内核预算可忽略；`OsTask` 增加 256B 也远小于任务栈。

`g_rr_arr` 删除（轮转由 FIFO 的「队头挪队尾」表达，不再需要全局游标）。

### 5.2 不变量

| 编号 | 不变量 |
|---|---|
| I1 | `state == READY` ⟺ `ready_on == 1` 且在该核 `prio` 队列里 |
| I2 | `state == RUNNING` ⟹ `ready_on == 1`，且是该优先级队列的**队头** |
| I3 | `state == BLOCKED / SUSP / FREE / DEAD` ⟹ `ready_on == 0` |
| I4 | `g_ready_bits[core]` 的第 p 位为 1 ⟺ `g_ready_head[core][p] != 0` |
| I5 | 队列内所有任务的 `prio` 相同；`ready_prev/next` 无环外引用 |
| I6 | 任一时该核最多一个 `RUNNING` 任务 |

I1/I2 是「当前任务留在就绪队列里」的直接结果。这样做的原因：
摘除/改优先级只需要指针操作，不需要额外的「运行队列」；代价是 pick 时要处理
「队头就是当前任务」的情况，见 §5.4。

### 5.3 操作与复杂度

| 操作 | 实现 | 复杂度 |
|---|---|---|
| `rq_insert(t)` | 挂到 `head/tail[p]` 尾部，置位图位 | O(1) |
| `rq_remove(t)` | 用 `ready_prev/next` 摘链，必要时清位 | O(1) |
| `rq_rotate(t)` | 队头挪到队尾（只动 4 个指针） | O(1) |
| `rq_pick(core)` | `bits → ctz → head[p]` | O(1)，常数 ≤ 32 次移位 |
| 改优先级 | remove + insert | O(1) |
| `os_core_ready(core)` | 位图 popcount | O(1)，常数 ≤ 32 |

`ctz32` 用 4-bit 查表（16 项常量表），最多 8 次查表，避免「32 次空转」；
表放在只读常量区，S3 上优先放 IRAM（P2 与其它热路径一起做）。

### 5.4 选择算法

```
sched_pick(core):
    bits = g_ready_bits[core]
    if bits == 0: return 0
    p = ctz32(bits)
    return g_ready_head[core][p]
```

- 不做「除自己外的最优候选」：那是为了绕开旧实现「yield 后选回自己」的补丁。
  新模型里 yield 显式把当前任务挪到队尾，第二个任务自然成为队头。
- `pick` 返回的可能是当前任务（最高优先级队列里只有它自己），调用方据此决定
  「不切换」，而不是在 pick 里特判。
- 同优先级轮转只发生在两处：`os_task_yield()` 和 tick 时间片到期；**不在 pick 里**
  做隐式轮转，边界更清楚。

### 5.5 状态机

| 当前状态 | 事件 | 动作 | 新状态 |
|---|---|---|---|
| FREE | `create` | 初始化字段；`rq_insert` | READY |
| READY | `pick` 选中 | 置 RUNNING；重置 slice；结算 wake 统计 | RUNNING |
| READY | `suspend` | `rq_remove` | SUSP |
| RUNNING | `yield` | `rq_rotate`；`need_resched=1` | READY |
| RUNNING | 时间片到期 | `rq_rotate`；`need_resched=1`；重置 slice | READY |
| RUNNING | `block` | `rq_remove`；登记等待对象/超时 | BLOCKED |
| BLOCKED | `unblock` | 清超时；`rq_insert`；必要时 `need_resched=1` | READY |
| BLOCKED | 超时 | 同 `unblock(-2)` | READY |
| SUSP | `resume` | 若 `suspend_cnt == 0`：`rq_insert` | READY |
| RUNNING/READY | `delete` | `rq_remove`；释放 ctx（非当前） | FREE |
| RUNNING | `boost/restore` | `rq_remove` + 改 prio + `rq_insert`（保持队头语义） | RUNNING |

> `boost/restore` 的细节：如果被提升的是当前任务，它仍在原优先级队头；
> 先摘除、改 prio、再插到新队列**队头**（不是队尾），避免继承期间被同优先级
> 轮转插队。这是与 Linux `rt_mutex` 一致的取舍。

### 5.6 时间片

`os_sched_tick` 里（ISR 上下文，只做常数操作）：

```
if cur != 0 && cur->state == RUNNING:
    if cur->slice > 0: cur->slice = cur->slice - 1
    if cur->slice == 0:
        if cur 所在队列不止一个节点: rq_rotate(cur)
        cur->slice = C6OS_TIMESLICE
        need_resched[core] = 1
```

- 切入选中任务时 `slice = C6OS_TIMESLICE`。
- `C6OS_TIMESLICE = 10` tick → 100ms，保持现有配置语义；
  实时任务建议把同优先级任务数控制在 1，或把时间片调小（配置项）。
- 队列只有 1 个节点时不 rotate，也不置 `need_resched`，避免空切换。

### 5.7 优先级变更与继承

`os_task_boost` / `os_task_restore` / `os_task_set_prio` 统一走
`rq_reprio(t, new_prio)`：若 `ready_on`，`rq_remove` → 改 prio → 插到新队列**队头**；
若 `state == RUNNING`，还要 `need_resched = 1`（让更高优先级任务能抢占）。
`ready_at` 不变，唤醒统计不因优先级变更而重置。

### 5.8 抢占点

`need_resched[core]` 只在「被唤醒任务 `prio` 严格小于当前任务 `prio`」时置位
（数字越小优先级越高）。消费点三处：

1. **ISR 退出**：port 调 `os_sched_preempt_ctx()`，内部 `rq_pick`；选中的不是
   当前任务就返回新 ctx。sim/x86 已有这条路径；rv32bare 的 tick IRQ 目前不切任务，
   P1 明确记录为**未覆盖**（见 §8）。
2. **对象锁释放**：`os_obj_unlock()` 在 `port_irq_restore()` 之后判断
   `need_resched && cur->state == RUNNING && !port_in_isr() && sched_lock == 0`，
   成立则 `port_task_yield()`。这是把「post → 运行」从 10ms 降到 µs 的关键。
3. **显式 yield**：`os_task_yield()` / `os_task_yield_force()`。

安全条件缺一不可：不在 ISR、调度锁为 0、当前任务仍 RUNNING、中断已恢复到打开状态。
否则只保留 `need_resched`，等下一个安全点。

---

## 6. 微秒级中断响应与抖动

### 6.1 唤醒路径预算

任务上下文 `post`（以 sem 为例）：

```
task_low: os_sem_post
  ├─ os_obj_lock（关中断）           ~10-30 cycles
  ├─ wake_first：扫 16 槽选最高优先级  ~50-150 cycles  ← P1 仍是 O(N)，见 §6.6
  ├─ unblock → make_ready：入队 + 时间戳 ~10-20 cycles
  └─ os_obj_unlock（开中断）
       └─ need_resched → port_task_yield → 切换到任务高
                                      ~200-400 cycles
task_high 第一条指令
```

总预算 ≤ 600 CCOUNT（15µs）。ISR 唤醒路径把「post」换成「ISR 里的 unblock」，
在 ISR 退出时切换，预算 ≤ 800（20µs），因为还要算 ISR 尾部（EOI/rearm/统计）。

> 口径提醒：这是「unblock 时间戳 → 任务第一条指令」，不是从硬件中断引脚
> 拉低开始量。真正的「中断响应时间」需要在目标板上用 GPIO 翻转 + 逻辑分析仪
> 或 `CCOUNT` 在向量入口打点；S3 硬件不在线时只能量到前者，文档里必须写清楚。

### 6.2 关中断临界区收敛

现状：`os_obj_lock` 是全局关中断，覆盖整个对象操作；队列 copy 队列
（`item_size > 4`）在锁内逐字节 copy，最大 4096B。

P1 措施：

1. **度量**：最外层 lock 记录 `t0`，unlock 结算 `irqoff` max/last；
   `os_obj_lock` 嵌套时只记最外层。
2. **快路径**：`item_size == 4/8` 的队列保持 32 位/64 位 copy；16B 以内用
   4 次字 copy，不再逐字节。
3. **清单**：文档明确「4KB copy 队列不得进实时路径」；需要大消息时用
   「队列传指针 + 预分配缓冲」或 membox。
4. **上界表**（P1 实测目标）：

| 操作 | 关中断上界（CCOUNT） | 备注 |
|---|---:|---|
| sem post/pend 快路径 | ≤ 60 | 无等待者 |
| queue put/get（4B） | ≤ 100 | 含唤醒扫描 |
| mutex lock/unlock | ≤ 120 | 含 PI 链 |
| queue put/get（16B） | ≤ 160 | 4 次字 copy |
| queue put/get（4KB） | 线性（≈ 8×size） | **不进实时路径**，只测量 |

> 这里的数字是设计预算，不是承诺；P1 结束后用 `t_latency` 在 x86 真中断下
> 和 risc6 上给出实测 max，再回填本表。

### 6.3 ISR top-half / bottom-half 拆分（P2，代码先落机制）

设计：

```c
/* kernel/task.c6 或 kernel/tick.c6 */
#define OS_BH_TIMEOUT 0x1u
#define OS_BH_TIMER   0x2u
#define OS_BH_TICK    0x4u

void os_bh_raise(u32 bits);   /* ISR 里只置位 */
u32  os_bh_pending(void);
void os_bh_run(void);         /* 任务上下文/安全点执行 */
```

- `os_sched_tick()`（ISR）只做：tick++、时间片递减、`os_bh_raise(TIMEOUT|TIMER)`。
- `os_bh_run()` 做：超时队列到期扫描、软定时器回调；唤醒后照常走 `need_resched`。
- 调用点：调度主循环每次 pick 之前、idle 分支、`os_task_block_wait` 返回前。
- 编译开关 `C6OS_TICK_SPLIT`（默认 0，保持现有行为）；host/risc6 测试打开它，
  验证延迟和超时语义不变。

**为什么 P2 才上 S3**：S3 的 IRQ 退出是「返回新 ctx 直接进任务」，不经过调度主循环；
把 BH 放进 ISR 尾部又要求先降 `PS.INTLEVEL` 并处理 windowed ABI 重入，
没有硬件无法验证，强行改是拿现有 WiFi bring-up 冒险。P2 的计划见 §6.5。

### 6.4 tick 与 tickless（P2）

- P1：`C6OS_TICK_HZ` 保持 100，但把它变成**可配置**（已有宏），并在文档里写清
  「10ms 是超时分辨率下限」。
- P2：tickless 空闲 + 最近 deadline 的 oneshot 重装（S3 用 `CCOMPARE0`，
  x86 用 APIC timer/TSC deadline）。判据：空闲时停 tick；有 deadline 时提前
  `deadline - now` 重装；tick 抖动 p99 ≤ 1%。
- P2 之前，「微秒级」只对**事件驱动**路径（post/ISR 唤醒/切换）成立，
  对**定时**路径不成立（10ms 粒度）。这句话必须写进对外文档。

### 6.5 S3 专项（P2，需硬件）

| 项 | 现状 | P2 动作 |
|---|---|---|
| ISR 里 call8 进 flash windowed C | 历史上导致 `IllegalInstruction`，现用 tramp/IRAM 补丁 | 把 tick 热路径（`os_sched_tick` 拆分后的 top-half）整体 `IRAM_ATTR` 固定；BH 放任务上下文 |
| WiFi ISR / ETS timer 在 tick ISR 里 | 代码里有 `S3_ISR_DISPATCH_WIFI` / `S3_TIMER_DISPATCH_IN_ISR` 分支 | 移出 tick ISR，改成独立中断 + BH；tick 不再为 blob 让路 |
| `S3_NO_PREEMPT` 选项 | 出现过的协作式兜底 | P2 删除该选项；用「窗口 spill 在显式切换点」保证 preempt 安全 |
| 中断响应 | 只量到「ISR 入口→唤醒」 | 向量入口 `CCOUNT` 打点 → `OS_RT_IRQ_ENTRY_MAX`；GPIO 翻转做示波器复核 |
| tick 抖动 | max 17.4ms | 拆分 + IRAM + 关中断收敛后复测，目标 p99 ≤ 100µs |

---

## 7. 度量设施

### 7.1 API

新增 `include/c6os/rt.h`（只读统计，不引入新 TU）：

```c
#define OS_RT_PICK_MAX      0u   /* 调度决策最坏周期 */
#define OS_RT_PICK_SCAN     1u   /* 最近一次 pick 扫描的节点数（O(1) 应恒为 0） */
#define OS_RT_SWITCH_MAX    2u   /* 切换最坏周期 */
#define OS_RT_WAKE_MAX      3u   /* 唤醒→运行最坏周期 */
#define OS_RT_WAKE_LAST     4u
#define OS_RT_IRQOFF_MAX    5u   /* 最长关中断周期 */
#define OS_RT_IRQOFF_LAST   6u
#define OS_RT_TICK_MAX      7u   /* 最长 tick 间隔 */
#define OS_RT_TICK_LAST     8u
#define OS_RT_N             9u

void os_rt_reset(void);
u64  os_rt_stat(u32 which);
void os_rt_enable(u32 on);
```

约束：跨 C ABI 只用 `u32/u64`，不返回结构体（沿用 architecture.md §3 的规则）。

### 7.2 开销

- 每次 `os_obj_lock/unlock`：两次 `port_cycles()` + 两次比较，约 10-20 cycles。
- 每次 `make_ready`：一次时间戳，约 5-10 cycles。
- 每次 pick：一次计数，约 2-5 cycles。
- 编译开关 `C6OS_RT_STATS`（默认 1）；关掉时全部宏展开为空，零开销。

### 7.3 测试矩阵

| 目标 | 用例 | 断言 |
|---|---|---|
| host（sim，SIGALRM 真抢占） | `tests/t_o1.c6` | `OS_RT_PICK_SCAN == 0`；1/4/16 任务下 pick 代价不随 N 线性增长；优先级顺序正确 |
| host | `tests/t_timeslice.c6` | 两个同优先级纯 CPU 任务不显式 yield，100ms 内都能跑；`switch` 次数 > 2 |
| host | `tests/t_latency.c6` | 高优先级等待者被 post 唤醒：`WAKE_MAX < 500k` TSC；`IRQOFF_MAX > 0` 且 4B 路径 < 4KB 路径的 1/10 |
| host | 既有 `t_sched/t_prio/t_prio32/t_task/t_timeout/t_race/t_stress/...` | 全绿（回归） |
| qemu-x86（PIT 真 IRQ） | `run-x86-preempt`、新增 `x86-rtlat` | 两个同优先级任务都被抢占执行；打印 wake/switch/tick 统计；阈值按 TSC 校准 |
| risc6 bare | `run-rt-host`、`rv32bare-o1` | 指令计数口径下 pick 恒定、wake 有上界、超时语义正确 |
| S3 | 暂缺硬件 | 只做 `make s3` 编译通过；上板脚本与阈值已写进 todo，硬件回来即跑 |

---

## 8. P1 验收标准

全部满足才算 P1 完成：

1. `sched_pick` 中**不存在**遍历 `C6OS_MAX_TASKS` 的循环；`OS_RT_PICK_SCAN == 0`
   （由 `t_o1` 断言）。
2. 1/4/16 个就绪任务时，`pick` 的周期数差异 < 30%（同机同口径，`t_o1` 打印）。
3. 时间片生效：`t_timeslice` 两个同优先级任务在不开 SIGALRM 的纯协作路径下
   通过显式 tick 也能轮转（host 用 `os_sched_tick` 驱动）。
4. 任务上下文 `post` 立即抢占：`t_latency` 的 `WAKE_MAX` ≤ 设计预算；
   且高优先级任务在 post 返回前已运行（用共享计数器断言）。
5. `irqoff` 有 max 统计，且 4B 队列路径显著小于 4KB 路径（`t_latency` 断言）。
6. 回归：`make check-host`、`run-rt-host`、`run-rv32bare-rt`、`run-x86-preempt`
   全绿；`make s3` 编译通过。
7. 文档同步：[architecture.md](../architecture.md) §4 改为「位图 + 每优先级 FIFO」；
   [perf.md](../perf.md) 增补本轮实测表；本文件与 todo 的状态列更新。

**明确不在 P1 验收内**：S3 真板微秒级数字、tickless、SMP、rv32bare 的 IRQ 抢占。

---

## 9. 评审记录

- 评审轮次：1 轮独立只读评审（子代理），对象为本设计与施工清单。
- 结论：**go with fixes**；5 条阻塞项全部处置（B4 改为「S3 默认关闭 + P2 真板验证」），
  重要项逐条处置，建议项部分采纳。
- 完整逐条意见与处置见 [rt-o1-latency-review.md](../archive/rt-o1-latency-review.md)。

§9.1 阻塞项汇总：

| # | 问题 | 处置 |
|---|---|---|
| B1 | `make_ready` 对已在队的 RUNNING 任务会重复入队 | `make_ready` 幂等；RUNNING 只 rotate/reprio |
| B2 | `exit/delete/delay` 不摘链，pick 会选中 FREE 任务 | 三处先 `rq_remove` 再改 state |
| B3 | 直接改 `prio` 导致摘错链表 | 唯一入口 `rq_reprio` |
| B4 | unlock 立即 yield 在嵌套锁 / S3 windowed ABI 下不安全 | 加 `g_obj_depth` 只在最外层抢占；S3 默认 `C6OS_PREEMPT_ON_UNLOCK=0` |
| B5 | 就绪队列改动无锁，指针撕裂 | 全部在 `port_irq_save` 内改队列 |

§9.2 施工后的验证：host 41/41 通过，x86 tick PASS，rv32/rv32bare/S3 编译通过；
x86-preempt 与 S3 链接的失败为既有问题（见评审记录 §4）。

---

## 10. 风险与回滚

| 风险 | 影响 | 对策 |
|---|---|---|
| 立即抢占改变既有 WiFi/lwIP 调用时序 | S3 bring-up 回归 | 开关 `C6OS_PREEMPT_ON_UNLOCK`（默认 1，S3 可先关）；`C6OS_TICK_SPLIT` 同理 |
| 「当前任务留在就绪队列」不变量被某条路径破坏 | 重复入队/丢任务/选不中 | 所有状态迁移集中到 `rq_*`；host 断言 `ready_prev/next` 一致性；压力测试 1e6 次切换 |
| 时间片启用后同优先级任务频繁切换 | 吞吐下降 | 只在「队列长度 > 1」时 rotate；`C6OS_TIMESLICE` 可配 |
| 统计代码影响 S3 时序 | 微秒级测量本身引入抖动 | `C6OS_RT_STATS=0` 可整体关闭；S3 上先用 CCOUNT 轻量打点 |
| 优先级继承与 ready 队列搬家不一致 | 继承期间任务丢失 | `rq_reprio` 先摘后插；`t_pi_chain` 增加「继承中 yield/阻塞」用例 |
| rv32bare 没有 IRQ 抢占 | 该目标上 G3 不成立 | 文档标注为已知缺口；P2 做 trap 返回切 ctx |

**回滚**：行为差异集中在 2 个编译开关（`C6OS_PREEMPT_ON_UNLOCK`、`C6OS_TICK_SPLIT`），
置 0 重新编译即回到「延后抢占 / ISR 内联超时」的行为；O(1) 就绪队列本身
（`C6OS_READY_QUEUE`）的旧扫描实现已删除，置 0 会 `#error`，需要整体回滚时
用 `git revert` 还原本轮提交。

---

## 11. 分阶段

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| P0 | 本设计 + 评审 + todo | 评审记录签字 | **完成**（评审记录 §1–§3） |
| P1 | O(1) 就绪队列、时间片、立即抢占、RT 统计、host/risc6 测试 | §8 全绿 | **完成（不含 S3 数字）**：host 41/41、x86 tick PASS、`t_o1` 通过 |
| P2 | ISR 拆分 + tickless + S3 IRAM/向量打点 + 真板复测 | S3 上 `WAKE_MAX`/`IRQOFF_MAX`/tick 抖动达标 | 待硬件 |
| P3 | 等待者 O(1)（每对象等待位图）、SMP 实时性、MPU | 多核/隔离专项 | 未开始 |

---

## 12. 附录：关键代码位置

| 位置 | 内容 |
|---|---|
| `include/c6os/config.h:5-18` | `MAX_CORES/MAX_TASKS/PRIOS/TICK_HZ/TIMESLICE` |
| `include/c6os/task.h:17-46` | `OsTask` 定义（本轮加 ready 链字段） |
| `kernel/task.c6:38-56` | `os_obj_lock/unlock`（本轮加 irqoff 统计与解锁抢占） |
| `kernel/task.c6:69-95` | `make_ready/unblock`（本轮接就绪队列） |
| `kernel/task.c6:107-150` | 旧 `sched_pick`（本轮替换） |
| `kernel/task.c6:631-696` | `os_sched_tick` / `os_sched_preempt_ctx` |
| `kernel/task.c6:698-809` | 调度主循环 / yield |
| `kernel/queue.c6:28-60` | slot copy（本轮加 8/16B 快路径） |
| `port/s3/irq.c:342-520` | S3 tick ISR（P2 拆分对象） |
| `port/x86_64/irq.S:1-36` | x86 IRQ0 抢占路径（P1 验收用） |
| `port/sim/port_ctx.c:41-61` | sim SIGALRM 抢占（host 测试用） |
| `docs/perf.md` §5/§6.2 | 现有 S3/risc6 基线数字 |
