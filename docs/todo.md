# 任务板（M0–M65 + WiFi bring-up）

> 状态列：`未开始` / `进行中` / `完成` / `阻塞`
> 规则：每个里程碑一个提交；验收数字写进提交信息；P0 未完成不进入 M0。

---

## P0 准备（施工前置）

| 编号 | 任务 | 产出 | 验收 | 状态 |
|---|---|---|---|---|
| P0-1 | 安装 Xtensa 工具链 | `~/.c6os/toolchain/xtensa-esp-elf`（16.1.0） | `xtensa-esp32s3-elf-gcc --version`；`-mabi=call0` 可编（`-mcpu=esp32s3`/`-msoft-float` 均不支持） | 完成 |
| P0-2 | esptool | 5.6.0（系统 pip） | `esptool version`；能连 `/dev/ttyACM0` | 完成 |
| P0-3 | 硬件实测 | README「已知硬件」 | chip-id / flash-id / PSRAM 8MB / MAC | 完成 |
| P0-4 | 原厂 flash 备份 | `build/backup/flash-16MB.bin` + sha256 | 读回 16MB，可回滚 | 完成（sha256 `fa1a3fcb…8dfe`） |
| P0-5 | 屏型号/引脚确认 | `boards/xiaozhi-s3-spi.h` | RDDID 或卖家资料确认 IC + 引脚 | **完成**：屏幕为 **ST7789 240×240 SPI**；引脚 SDA=10/SCL=9/DC=8/CS=14/RES=18/BL=13 与上游 `78/xiaozhi-esp32` v2.5.0 的 `xingzhi-cube-1.54tft-wifi/config.h` 逐项一致（原文已抓取核对），出处在 `docs/s3-board-identification.md` |
| P0-6 | 仓库骨架 + 设计文档 | README + docs/5 篇 | 文档评审通过 | 完成 |

> P0-4 必须在任何 `write-flash` 之前执行。

---

## M0 骨架（启动/控制台/panic/idle）

| 任务 | 细节 | 验收 | 状态 |
|---|---|---|---|
| M0-1 `port/s3/start.S` | 设 SP、清 bss、跳 `port_init`（WDT 移到 C 侧关） | S3-1：串口打印 `c6os s3 boot` | 完成（实测输出 `c6os s3 boot` / `c6os: alive`） |
| M0-2 `port/s3/memmap.h` | IRAM `0x40370000+448K`、DRAM `0x3FC88000+480K`、栈顶 | S3-2：打印段用量/栈顶/`sizeof(TCB)` | 完成（link.ld + image-info 段地址核对） |
| M0-3 控制台 | USB-Serial/JTAG FIFO 轮询写；UART0 备选 | 同一根 USB 线可输入输出 | 完成（PHY 抢回 USJ + 时钟/PAD 使能后实测有输出） |
| M0-4 `kernel/panic.c6` | 陷阱帧打印（pc/ps/a0–a15/任务名）、宕机循环 | 故意 `os_panic` 能打印完整帧 | 完成（host `os_panic_frame` + 日志回放 PASS；S3 level-1 向量按 `EXCCAUSE==4` 区分定时器中断与异常，异常走 `s3_trap` 打印 cause/pc/ps 后停机，`ill` 实测 `TRAP cause=0 pc=...`） |
| M0-5 `kernel/log.c6` | 4KB 环形日志、`kprintf` 最小格式化 | `%d/%u/%x/%s/%p/%llu` 正确 | 完成（4KB 环形日志 + `rt/kprintf.c`，host 断言 PASS） |
| M0-6 空闲任务 + tick 空转 | `port_idle`（`waiti 0`）、CCOMPARE0 100Hz | S3-3：1 秒 100 tick（±1%） | 完成（S3 实测 `elapsed=100` / `PASS: tick`；40MHz XTAL 下 400k cycles/tick） |
| M0-7 参考机 | sim/x86/rv32 三个 port 的 `port_init` 最小实现 | `make check-all` 绿 | 完成（新增 `check-all = check-host + x86 + rv32`；clean 后 host 34 项全 PASS，x86/rv32 构建 PASS） |

**M0 验收**：三参考目标打印 banner；S3 上串口有 banner + tick 计数；`make s3` size 在预算内。

### M0 实测记录（2026-11）

- `esptool elf2image` 普通头（带 SHA256）烧到 `0x0` → ROM 报
  `Invalid image block, can't boot.`（`ets_main.c 329`）。
- 改用 `--ram-only-header --flash-freq 40m` 后 ROM 接受镜像：只打印
  `ESP-ROM:esp32s3-20210327` 后静默，说明已跳进 `_start`，但控制台未出字。
- 原厂 16MB flash 已备份到 `build/s3/backup/flash-16MB.bin`
  （sha256 `fa1a3fcb…8dfe`，build/ 被 git 忽略）。
- 下一步：核对 USB-Serial/JTAG 时钟/PHY（`SYSTEM_PERIP_CLK_EN1` bit10、
  `CONF0` bit14）与主机重枚举；必要时用 ROM `ets_printf` 做对照。
- 根因（镜像）：esptool 生成的第三个段 `0x403c927e` 落在第二段
  （`0x403c9000+0x280=0x403c9280`）内部，**段重叠** → ROM 判
  `Invalid image block`。已把 `.rodata` 合并进 `.text`，镜像变为 2 段
  （DRAM + IRAM），待复测。
- 当前：旧镜像使 ROM 在 `ets_main.c` 死循环并每 ~300ms 被 TG0WDT 复位，
  USB 反复重枚举、`/dev/ttyACM0` 消失；需按住 BOOT 再复位进入下载模式后重烧。
  已加 `tools/flash-s3.sh`：等待端口稳定后自动重试烧写；恢复步骤见
  `docs/porting-esp32s3.md`「USB 下载模式恢复」。
- host 参考机冒烟已通过：`c6 --emit-llvm` → `clang/lld` + `libtcc1` + `port/sim`，
  输出 `c6os host smoke` / `PASS`（`make check-host`）。
- `kprintf` host 断言 PASS（`%d/%u/%x/%X/%s/%c/%p`、宽度/补零）。c6 的 `va_arg`
  在 LLVM IR 路径输出错位，故格式化实现移到 `rt/kprintf.c`（C），c6 侧保留
  `kputc/kputs`；目标侧同一份 C 交 xtensa-gcc。
- tick 计数/换算 host PASS（`os_tick_get/advance`、100Hz、`ms<->ticks`）。
- M1 最小调度器 host PASS：16 槽静态池、`os_task_create/yield/exit/start`、
  同优先级轮转，两任务顺序 `ABab`；sim 用 ucontext（`port/sim/port_ctx.c`）。
- M1 补测 host PASS：`create/delete` 1000 次后 `os_task_count()==0`；
  `os_task_delay` + 虚拟 tick 顺序 `ABba`；就绪位图 + 软件 ctz 选优先级；
  每次切换检查栈底 `0xC6C0DEAD`，损坏走 `os_panic("task stack overflow")`。
- M3-1/M3-2 host PASS：信号量阻塞/唤醒（顺序 `BA`）、超时返回 `-2`（`T`）、
  互斥量递归与所有权移交（顺序 `AaB`）。
- M3-4 host PASS：事件 ANY 掩码 `0x2` 唤醒、ALL 掩码 `0x3` 两位置齐才唤醒、
  `os_event_clear` 后 `os_event_get` 只剩另一位。
- M4-1 host PASS：容量 1 的指针队列，生产者第二次 put 阻塞、消费者 get 唤醒，
  取回 1+2=3，顺序 `PGpg`；空队列 get 超时返回 0。
- M4-3/M4-4 host PASS：4×32B membox 耗尽返回空、非法/未对齐 free 返回 -1；
  8KB best-fit 堆 1000 次随机分配/释放后 `used==0`、`peak>0`。
- M2-3 host PASS：周期 2 tick 定时器第 2/4 tick 各命中一次，stop 后不再命中；
  一次性定时器只命中一次。
- M3-1/M3-3 host PASS：3 个等待者（prio 1/2/3）按优先级唤醒，顺序 `BCA`；
  `os_task_boost/restore` 在 prio 5↔1 间切换正确。
- M5 兼容层 host PASS：`LOS_SemCreate/Pend/Post/Delete` 走 `OsSem`，句柄 1..8，
  删除后 pend 返回 `LOS_ERRNO_SEM_INVALID`；`LOS_TickCountGet/Hz` 与 `os_tick_*` 一致。
- panic/环形日志 host 测试 PASS：`os_panic("boom")` 打印 `*** PANIC: boom ***`，
  回放 4KB 环里的 `boot ok`，再进 `--- halt ---`（sim 的 `port_panic_halt` 返回）。

---

## M1 任务与调度

| 任务 | 细节 | 验收 | 状态 |
|---|---|---|---|
| M1-1 TCB/对象池 | `struct OsTask`、16 槽静态池、magic 校验 | 创建/删除 1000 次无泄漏 | 完成（`magic=0xC6A50001` create 置位/delete+reap 清 0/lookup 校验，`t_task2` 删除后查找为空；C 侧不再解引用 OsTask，改用 `os_task_info`） |
| M1-2 就绪位图 | `u32 ready_bit` + 32 环形链、`clz` 选最高 | 位图单测 32 组 | 完成（`t_prio32`：31/5/10 三任务按 5→10→31 运行；32 个优先级逐个创建/运行全 PASS） |
| M1-3 创建/删除 | `os_task_create/delete`；自删除进 reap 链 | 自删除任务栈延迟回收 | 完成（`t_task2` 自删除后不返回、调度器延迟 `port_task_ctx_free` 并清 magic，`t_stress` 10^6 次无泄漏） |
| M1-4 挂起/恢复/延时 | `suspend_cnt`、`delay` 入超时队列 | 挂起计数嵌套正确 | 完成（`t_suspend` 嵌套 2→1→0 + 自挂起/他人恢复 PASS；delay 虚拟 tick PASS） |
| M1-5 时间片 | 10 tick 轮转，同优先级 FIFO | 两任务交替计数 1:1 | 完成（x86 PIT 抢占 `PASS: x86 preempt`；S3 定时器中断抢占 `ca=61198 cb=61311` / `PASS: s3 preempt`；host SIGALRM 异步抢占 `PASS: sim preempt`） |
| M1-6 栈哨兵 | 栈底 `0xC6C0DEAD`、每次切换检查 | 溢出必 panic 且打印任务名 | 完成（`t_overflow` 深递归覆盖哨兵，输出 `*** PANIC: task stack overflow ***` 后 `PASS`；sim 栈前留 64KB 安全垫） |
| M1-7 join | `os_task_join(timeout)` | 先 join 后退出、超时、删除后 join 三种路径 | 完成（`t_task2`：自删除、join 超时 `-2`、delete 后 join 返回 0，全部 PASS） |
| M1-8 上下文切换 | S3 call0 协作上下文（a0–a15/sp）；抢占陷阱帧后续补 | S3-4：两任务交替打印 1000 次无错 | 完成（S3 协作 `order: ABab` / `PASS: sched`；S3 定时器中断里 `os_sched_preempt_ctx()` 直接换任务，忙等任务不让出 CPU 也能 `PASS: s3 preempt`；x86 陷阱帧抢占 `PASS`） |

**M1 验收**：≥15 条断言；S3 上两任务交替；x86 裸机 1000 次切换寄存器一致。

---

## M2 tick 与软定时器

| 任务 | 细节 | 验收 | 状态 |
|---|---|---|---|
| M2-1 tick 计数/换算 | `u64` tick、ms↔tick 向上取整 | 边界（0/1/1000ms）正确 | 完成（计数/换算 host PASS；`ms→tick` 已改向上取整，0/1/101ms 边界断言通过） |
| M2-2 超时队列 | 按 deadline 有序插入/摘除 | 乱序插入 100 个，出队有序 | 完成（`kernel/timeout.c6` 有序数组 + u32 回绕比较；`t_timeout` 乱序 100 个、取消、到期弹出 PASS） |
| M2-3 软定时器 | 一次/周期、启动/停止/删除 | 周期计数误差 ≤1 tick/100 次 | 完成（一次/周期/启停 host PASS；S3 实测一次 100 tick 于第 100 tick 命中） |
| M2-4 抖动测量 | `CCOUNT` 记录 ISR 进出 | 打印 min/max/P99 | 完成（S3 真板：`min=400053 max=695423 avg=401052 p99dev=0 n=311`，`PASS: s3 jitter`；直方图 2k cycles/桶算 P99） |
| M2-5 虚拟时钟 | host/sim `os_test_tick(n)` | L1 无 wall-clock 依赖 | 完成（`port_virtual_tick` + `os_sched_tick` 虚拟推进） |

**M2 验收**：S3 上 100Hz 实测 ±1%；软定时器 100 次周期无漂移累积。

---

## M3 同步

| 任务 | 细节 | 验收 | 状态 |
|---|---|---|---|
| M3-1 信号量 | 计数、FIFO、超时、ISR post | 3 等待者按优先级唤醒 | 完成（pend/post/超时 + 3 等待者按优先级唤醒 host PASS） |
| M3-2 互斥量 | 递归、所有权移交、ISR 禁 pend | 递归 3 层解锁正确 | 完成（递归 + 所有权移交 host PASS；`port_in_isr` 下 block/delay panic，`t_isr` PASS） |
| M3-3 优先级继承 | `max(base, 等待者)`、链式重算 | 3 任务传递链反转对照通过 | 完成（`t_pi_chain`：L(5) 持 M1→M(3) 持 M2 等 M1→H(1) 等 M2，L 依次被抬到 3/1，`PASS: PI chain`） |
| M3-4 事件 | 32 位、AND/OR、清除、读后清 | 4 组组合断言 | 完成（ANY/ALL/clear + `LOS_WAITMODE_CLR` 读后清，`t_los_event_clr` 验证读走 0x1 后只剩 0x4） |
| M3-5 等待节点双归属 | 对象 pend 链 + 超时队列原子摘除 | post/超时/删除三方竞争 10^5 次无双重入队 | 完成（`t_race` 10^5 轮 pend/post/tick 竞争：成功+超时=100000、坏返回 0、任务数归零，`PASS: wait race`） |

**M3 验收**：反转对照组（无 PI vs 有 PI）延迟差 ≥5×；超时路径无泄漏。

---

## M4 IPC 与内存

| 任务 | 细节 | 验收 | 状态 |
|---|---|---|---|
| M4-1 `Queue@T` | 泛型队列、元素拷贝、满/空/超时 | 元素为结构体/指针/u64 三类 | 完成（`Queue@T` 按 `sizeof(T)` 深拷贝；`t_queue_generic` 验证 int/u64/结构体；指针队列 `os_queue_init` 与 LOS_Queue 仍 PASS） |
| M4-2 兼容队列 | `LOS_QueueCreate/Read/Write` | 与原生同一断言集 | 完成（`compat/los_queue.c6` + `t_los2` 的 LOS_Queue 读写/PASS） |
| M4-3 定长内存池 | `membox`、O(1) 分配、归属校验 | 耗尽返回 `OS_ENOMEM` | 完成（O(1) 分配/释放 + 归属/对齐校验，host PASS） |
| M4-4 best-fit 堆 | 块头/合并/对齐/统计 | 1000 次随机分配释放无碎片泄漏 | 完成（best-fit + 相邻合并 + 8B 对齐，1000 次随机 host PASS） |
| M4-5 统计 | 已用/峰值/最大空闲块 | 与手算一致 | 完成（`os_heap_used/peak/max_free`，分配后最大空闲块下降断言通过） |

**M4 验收**：队列三类元素；堆 1000 次随机操作后 `used==0`；OOM 路径可恢复。

---

## M5 双 API

| 任务 | 细节 | 验收 |
|---|---|---|
| M5-1 `include/los/*.h` | 类型/宏/原型与 LiteOS-M 对齐 | 用 LiteOS 示例头可编译 |
| M5-2 `compat/los_*.c6` | `LOS_Task/Sem/Mux/Event/Queue/Membox/Mem/Tick/Swtmr` | 每个对象两条路径结果一致 | 完成（Task/Sem/Mux/Event/Queue/Membox/Mem/Swtmr 均有 host PASS：`t_los`/`t_los2`/`t_los3`/`t_los4`） |
| M5-3 错误码映射 | `OS_*` → `LOS_*` | 映射表 100% 覆盖 | 完成（`t_los_err`：Sem 非法句柄/超时/重复删除、Task 空参/非法优先级/非法 ID、Queue 非法句柄，全部命中 `LOS_ERRNO_*`） |
| M5-4 一致性测试 | 同一断言集跑原生/兼容 | 输出逐行一致 | 完成（`t_consistency` 对 Sem/Queue 分别跑原生与 LOS 两路：post→pend、超时失败、put/read 值与字节一致，输出 `PASS: native/LOS consistency`） |

**M5 验收**：`make check-host API=both` 双份全绿；LiteOS 风格 demo 可跑。

- **S3 上 IPC/内存池冒烟（2026-11）**：`tests/t_s3_ipc.c6` 在真板依次跑
  sem/mutex/event/queue/membox/heap 的非阻塞路径，串口输出 17 行
  `PASS: ...` + `ALL PASS: ipc`。用于确认 c6→C99→Xtensa 下结构体布局、
  指针队列与堆对齐没有 32 位目标特有的问题。

---

## M6 中断与 HWI

| 任务 | 细节 | 验收 |
|---|---|---|
| M6-1 向量表 | `HwiCreate/Delete`、优先级、使能 | 3 个外设中断共存 | 完成（`kernel/hwi.c6` 32 槽注册表 + `compat/los_hwi.c6` 双 API；`t_hwi` 3 个 IRQ 共存/参数/禁用/重复注册/删除 + LOS_Hwi 全 PASS） |
| M6-2 下半部 | ISR → 任务唤醒延迟 | S3-5：延迟 < 100µs | 完成（S3 定时器 ISR 末尾 post 信号量唤醒任务，100 次 `min=2943 avg=2992 max=4486` cycles，平均 74.8µs < 100µs，`PASS: s3 irq latency`） |
| M6-3 嵌套/关中断 | `port_irq_save/restore` 嵌套计数 | 嵌套 5 层恢复正确 | 完成（`t_irq_nest` 5 层深度 0→4→0，`PASS: irq nest`；sim 计数、x86 RFLAGS.IF、S3 `rsil/wsr ps`、rv32 用户态 no-op） |
| M6-4 ISR 安全 API | post/set/put/resume 白名单 | ISR 里误用阻塞 API 必 panic | 完成（`os_task_block_arg`/`os_task_delay` 检查 `port_in_isr` 并 panic；`t_isr` 输出两条 PANIC 后 PASS） |

**M6 验收**：ISR 唤醒任务延迟实测；嵌套中断不丢 tick。

---

## M7 shell 与屏

| 任务 | 细节 | 验收 |
|---|---|---|
| M7-1 shell | COBS 帧 + 命令表（ps/free/tick/date/log/reboot） | 每条命令输出正确 | 完成（host `t_shell` 捕获断言；S3 真板 USB 串口输入 `help/tick/ps/free` 全通：`ps n=1 / 1 1 X sh`、`used=0 peak=0 maxfree=4080`） |
| M7-2 面板探测 | RDDID 识别 ST7789/ST77916，profile 兜底 | 两种面板都能点亮 | **真板完成（屏幕已点亮，用户目视确认）**（`rt/panel.c` host 匹配 PASS；真板确认为 **ST7789 240×240 SPI**，SCLK=9/SDA=10/DC=8/CS=14/RST=18/BL=13，上游出处见 `docs/s3-board-identification.md`。`port/s3/panel.c` 已改成 GPSPI2 硬件 SPI 并跑通初始化：`SPI_CLK_GATE` 少 `CLK_EN`(bit0) 导致模块时钟被门控是最关键的坑（写 `CMD.USR` 读回仍是 0、面板收不到任何字节），另外对齐了 mode 3、`CS_KEEP_ACTIVE`、GPIO21 电源保持；寄存器配方/自检手段/踩坑全部记在 **`docs/s3-panel-bringup.md`**。同时查清两起"整机像死机"的真正原因：①`volatile` 忙等循环触发的 `memw` 永久等待；②RTC 超级看门狗 SWD 未关导致每 ~3.5s 整片复位（现已关，见 `port/s3/console.c`）。**当前驱动有两条通路**：GPSPI2 硬件 SPI（数据通路已验证：MOSI 256 边沿/64B）与
bit-bang 兜底（PCNT 实测 512 边沿/64B、整屏填色 5.16M cycles ≈ 15fps）；
**硬件 SPI 的 SCLK 输出实测打不出边沿**（同一时刻 MOSI 有 256 个、SCLK 0 个，
GPIO9 软件翻转能数到 99，测量链路正常），所以 `port/s3/panel.c` 现在**默认走 bit-bang**（`g_bitbang=1`），demo/dash/`t_s3_lcd`
全用它；`s3_lcd_use_bitbang(0)` 可切回硬件 SPI 做实验。
详见 `docs/s3-panel-bringup.md` §4.5。**已由真板确认成像（用户目视：颜色/竖条/文字/仪表盘都对）**，`tests/t_s3_lcd_kiosk.c6`（当前留在板上跑）会
自动轮播 纯色红/绿/蓝 → 8 色竖条+文字 → 仪表盘一帧，串口同步打印各步耗时与 tick |
| M7-3 帧缓冲/字体 | RGB565、8×16 字体、`fill_rect/blit` | 240×280 全屏刷新率 ≥10fps | **真板完成**（`rt/gfx.c` RGB565 `pixel/get/fill_rect/blit`、8×8 字库 + `char16/text16` 把每行复制成 8×16 字符单元；`t_gfx` host PASS。真板：240×240×16bit 帧缓冲 115200B 放进扩展 DRAM（`link.ld` DRAM 起址 0x3FCA0000），`t_s3_lcd` 实测整屏填色 5.16M cycles、帧缓冲全屏 blit 5.81M cycles；用 SPI 分频反算 CPU 跑 **80MHz PLL**，折算 **≈14fps**，已过 ≥10fps 验收线，`PASS: s3 lcd`） |
| M7-4 仪表盘 | 任务表/CPU/内存/日志滚动 | 屏上数字与串口一致 | **真板通过**（`rt/dash.c` 绘制 tick/任务数/堆用量 + 任务行；`t_dash` host PASS；`tests/t_s3_dash.c6` 在 S3 上建 dash 任务，每帧 6.69M cycles（首帧含字体，≈5.9fps）画进 240×240 帧缓冲再 blit 上屏，串口同步打印同一组数字：`tick=57/83/109... tasks=3`，tick 稳定递增 ≈26/帧，说明定时器→调度器→dash 任务整条链路在真板成立；屏幕成像已由用户目视确认） |

**M7 验收**：屏显示与串口数据一致；shell 可交互。

---

## M8 收尾

| 任务 | 细节 | 验收 |
|---|---|---|
| M8-1 压力/长稳 | 随机创建/删除/超时 10^6 次 | 10 分钟无泄漏、无 panic | 完成（host `t_stress` 10^6 次 6.9s；S3 `t_s3_stress` 25000 轮创建/延时/回收，00:20:11→00:29:59 约 9m48s，`PASS: s3 stress`，无 panic） |
| M8-2 双核 | 第二核启动、每核就绪队列、IPI | 两核各自跑任务，负载均衡可观测 | **真板通过**（`tests/t_s3_core1.c6`：core1 裸核计数 → `core0 prid_raw=52685 core_id=0` / `core1 count=344 prid=1` / `PASS: core1`；`tests/t_s3_smp.c6`：两核各跑一个 yield 任务 → `PASS: s3 smp core1 scheduler`；`tests/t_s3_smp_sem.c6`：核 1 `os_sem_pend` 阻塞、核 0 `os_sem_post` 唤醒 → `PASS: s3 smp cross-core sem`。本轮修掉的三处：①`port/s3/ctx.S` 的 `port_task_switch`/`port_task_yield` 把核槽位写死成 0（双核共用同一份保存区）；②`port_task_switch` 必须**先压帧再算核号**，否则算下标用的 a3/a5/a6/a12 会毁掉被打断任务的寄存器（现象是随机 `TRAP cause=1c`）；③切换路径不能 `callx0` 进 C 函数（本工具 C 是 windowed 风格调用约定，callx0 不转窗口会冲掉 a12-a15），所以核号在汇编里直接读 PRID 与 `g_prid_base[0]` 比较。回归：`t_s3_lcd` 仍 `PASS: s3 lcd`、`t_s3_dash` tick 稳定递增。risc6 参考机侧另有 `--harts 2` 的 SMP 冒烟（`make check-sim`，`PASS: smp task a/b`、`PASS: smp cross-core sem`）。S3 真 IPI 仍未做（核 1 用忙轮询 `port_idle` 观测别核投递） |
| M8-3 FPU 优化（可选） | 惰性保存 FPU 帧；全镜像统一 ABI | 浮点任务切换上下文一致 | 跳过（可选；内核核心不使用浮点，S3 启动未使能 FPU） |
| M8-4 PSRAM（可选） | 8MB 初始化、帧缓冲迁移 | 大缓冲分配成功 | 跳过（可选；屏驱动未点亮，帧缓冲仍在内部 RAM） |
| M8-5 上板文档 | 烧写/回滚/量产镜像 | 新人按文档可复现 | 完成（`docs/board-s3.md`：工具链/构建/BOOT+RESET 烧写/USB 重枚举/串口/中断要点/故障表） |

**M8 验收**：10 分钟长稳 + 双核 demo + 文档复现。

---

## M9 文件系统（VFS + ramfs + 块设备 + FAT 只读）

设计见 `docs/vfs-net-design.md` §2。开关 `C6OS_VFS`（默认 0；为 0 时下列文件**不进对象列表**）。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ M9-0 门禁与 VFS 核心 | `include/los/los_fs.h` + `los_block.h`；`kernel/vfs.c6`（挂载表/路径解析/file 表）+ `kernel/romfs.c6`（把现有 newc cpio 包成只读 fs）+ `kernel/fsapi.c6`（`LOS_Fs*` + 按 fs 类型分发） | **完成**：`make check-vfs` → `PASS: vfs M9-0（romfs 挂载 + stat/open/read/readdir）`；`make check-vfs-zero` → S3 零侵入；施工记录见 `docs/vfs-net-design.md` §8 |
| ✅ M9-1 ramfs 可读写 | 32 节点静态池（文件名/父/兄弟/首子），数据按需 `os_heap_alloc/realloc`（复用内核堆，不另写分配器）；支持 create/write/read/lseek/readdir/unlink/mkdir/rmdir/rename(同父)/truncate | **完成**：`make check-vfs-ramfs` → `PASS: vfs M9-1（ramfs：写/读回/lseek/截断/改名/mkdir/rmdir/unlink）` |
| ✅ M9-2 块设备层 + ATA 写 | `include/los/los_block.h` + `kernel/blkdev.c6`（8 项注册表 + 函数表 + 参数校验）；`port_ata_write`（PIO + 每扇区先等空闲 + FLUSH CACHE）；直通、不做页缓存 | **完成**：`make check-vfs-blk` → 写 8 扇区到 LBA 20480 再读回逐字节一致 |
| ✅ M9-3 FAT16/32 只读 | BPB → FAT → 簇链 → 8.3 目录项；<8MB 镜像；不做长名/写/格式化 | `mkfs.vfat` 造的镜像挂上后 readdir 看到文件、read 内容一致 |
| ✅ M9-4 接到 Linux ABI | `LxFile.kind = LX_FD_VFS`；openat/read/write/lseek/fstat/newfstatat/getdents64/close 按 kind 分派；`/tmp` 挂 ramfs、`/` 仍是 romfs | `busybox sh -c 'echo hi > /tmp/x; cat /tmp/x'` 输出 `hi` |

**M9 验收**：M9-0..M9-4 全过。可复现的验收命令：
`make check-vfs`（一次 qemu 跑完 M9-0..M9-3 四条 PASS）、
`make check-linuxabi-m9`（M9-4，真跑用户态 glibc 程序）、
`make check-vfs-zero`（`C6OS_VFS=0` 时 S3 对象列表与尺寸零变化）。

## M10 网络（SAL + 最小协议栈 + e1000）

设计见 `docs/vfs-net-design.md` §3。开关 `C6OS_NET`（默认 0，同 M9 的零侵入要求）。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ M10-0 SAL 骨架 | `include/los/sal.h` + `kernel/sal.c6`（协议栈注册表 + 16 个 socket 的表 + 函数表分发；`priv` = 槽位号） | `make check-sal`、`make check-net-zero` |
| ✅ M10-1 ARP+IPv4+ICMP | `kernel/net/{netbuf,netif,arp,ip,icmp}.c6` + `include/los/net.h`；16 个静态缓冲、4 张网卡、8 项 ARP 表、20 字节头不分片、环回、echo；同步线对端也是一套完整协议栈 | `make check-ip`、`make check-net-zero` |
| ✅ M10-2 e1000 驱动 | `port/x86_64/e1000.c`：PCI `0xCF8/0xCFC` 枚举、MMIO（直接映射窗口扩到 0..4GB，1..4GB 按 UC）、RX/TX 各 16 个描述符、纯轮询；`kernel/net/netif_x86.c6` 把驱动挂到 NetIf | `make check-ping`（qemu 真跑 ping 10.0.2.2） |
| ✅ M10-3 UDP + socket 面 | `kernel/net/udp.c6`（8 槽 + 4 深队列 + RFC768 校验和 + 环回）+ `sal_udp.c6`（注册成 SalProto；SAL 的 priv 改为协议侧句柄） | `make check-udp`（环回语义 + slirp DNS 真往返） |
| ✅ M10-4 TCP 最小子集 | 三次握手/累计确认/固定窗口/超时重传/FIN；`listen/accept/connect/send/recv/select` | qemu 里 `GET / HTTP/1.0` 拿到宿主 `http.server` 的 `HTTP/1.0 200` |

**M10 验收**：M10-0..M10-4 全过；`C6OS_NET=0` 时零侵入。可复现的验收命令：

- `make check-sal` —— M10-0：假协议栈跑完整个 socket 面（注册表/16 槽/
  函数表分发/错误码透传），打印 `PASS: sal M10-0`；
- `make check-ip` —— M10-1：同步线对接两张网卡，验 ARP 学习/命中、ping 对端
  （帧逐字段校验）、ping 本机环回、不可达丢包、坏包计数、缓冲不泄漏；
- `make check-ping` —— M10-2：qemu `-nic user,model=e1000` 真跑，ARP 网关 +
  ping 10.0.2.2（slirp）拿到应答；
- `make check-udp` —— M10-3：SAL socket 语义（bind/sendto/recvfrom/poll/close）
  + 向 10.0.2.3:53 发 DNS 查询收到应答；
- `make check-tcp` —— M10-4：TCP 握手/收发/FIN（客户机连自己，环回完成）
  + 经 slirp 向宿主的 `python3 -m http.server 8000` 发 `GET / HTTP/1.0`
  拿到 `200 OK`；
- `make check-net-zero` —— `C6OS_NET=0` 时 SAL 与协议栈不进构建。

## M11 docker 镜像 → ISO → 虚拟机运行（可读写硬盘）

设计见 `docs/m11-docker-iso-design.md`。目标：把 `docker export/save` 出来的 rootfs 打成
一张可引导 ISO，qemu `-cdrom` 直接起机，镜像里的程序能跑，并且能往一块 FAT16 数据盘上写；
新增能力一律先走 LiteOS-M 兼容面（`LOS_Block*`/`LOS_Fs*`），Linux ABI 只做薄封装。
开关沿用 `C6OS_VFS`；ISO 变体额外带 Linux ABI（`LINUX_ABI=1`）。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ M11-0 ISO 启动链 | `port/x86_64/cd0.S`：El Torito no-emulation 引导块，`int 13h` AH=42h 每块 2048 B 读 32 块到 0x20000 暂存，unreal mode + `rep movsb` 搬到目标物理地址；`tools/mkiso.py` 生成最小 ISO9660 + El Torito（LBA 布局确定）；`tests/t_iso.c6`；`iso` 变体 | `make check-iso` → `PASS: iso M11-0` |
| ✅ M11-1 ISO 内嵌只读 rootfs | `cd0` 第二段载荷把 `rootfs.cpio` 搬到 `0x00800000`；引导信息块（`0x7000`，魔数 `C6IS`）；`port_phys_reserve()` 从 PMM 里挖掉这段；内核从内存挂 romfs 到 `/`；`LOS_FsReaddir/Stat/Open/Read` 能看见镜像里的文件 | `make check-iso-rootfs` → `PASS: iso M11-1` |
| ✅ M11-2 可写硬盘（FAT16 写） | `fatfs.c6` 的 create/write/append/truncate/unlink/mkdir/rmdir + first-fit 簇分配与簇链伸缩；`fsapi.c6` 的写类操作接上 fatfs 分支。**偏差**：设计里的「ops 分发表」重构没做，仍按 FS 名字分支（理由见设计文档 §9 M11-2），ops 表留在 M11-4 之后 |
| ✅ M11-3 docker 镜像 → ISO | `tools/mkdockeriso.py`：`docker save` tar / rootfs 目录 → 去 whiteout 扁平化 → newc cpio → `tools/mkiso.py` 打 ISO + `tools/mkfat.py` 造数据盘 + 从镜像 config 取 Entrypoint/Cmd 写 `/etc/c6os.cmd`；ISO 里按 ENTRYPOINT 跑镜像程序，写 `/data`，宿主校验 | `make check-docker-iso` → `PASS: docker M11-3` |
| M11-4（延伸，未做） | ramfs 去 32 节点/8KB arena；Linux ABI 的 socket 面（`socket/bind/connect/listen/accept`）；ATAPI 只读 CD 块设备；动态 musl 镜像 | 各自 `check-*` |

**M11 验收**：M11-0..M11-3 全过。可复现的验收命令：

- `make check-iso` —— M11-0：`-cdrom` 起机到内核并打印 banner；
- `make check-iso-rootfs` —— M11-1：ISO 里的 rootfs 挂到 `/`，能列目录/读文件；
- `make check-fat-write` —— M11-2：`/data`（FAT16）建/写/删/同步，宿主挂载后内容一致；
- `make check-docker-iso` —— M11-3：docker 镜像 → ISO，起机跑镜像 ENTRYPOINT，往 `/data` 写，宿主校验。

## M12 真实 Alpine minirootfs 从 ISO 起起来（musl 动态链接）

M11-3 跑的是自造的 9 KB 程序。M12 换真的：Alpine 3.20 官方 minirootfs 当 ISO 的
rootfs（`/bin/busybox` 是动态 PIE，解释器 `/lib/ld-musl-x86_64.so.1`），按
`sh -c '脚本'` 跑起来，串口就是它的终端，`/data` 是可写 FAT16。
细节见 `docs/m11-docker-iso-design.md` §9 M12。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ M12-0 Alpine minirootfs 上 ISO | `Makefile` 的 `x86-alpine`/`run-x86-alpine`/`check-alpine`（minirootfs 按需下到 `build/x86/alpine/`）；`tests/t_iso_alpine.c6`；`linux/tty.c` 串口行规程（轮询泵 + 阻塞 read + 应答 `ESC[6n`）；`fs.c` 节点数 64→1024、路径归一化与符号链接解析；`mk-initramfs.py` 支持悬空链接；`cd0.S` 大载荷走 unreal mode | `make check-alpine` → `PASS: alpine M12` |
| ✅ M12-1 c6 静态指针初始化器 | 编译器 bug：数据段的指针槽留 0、靠 `@__llvm_init` 启动时补，裸内核不跑构造函数就永远是 0（`sh -c` 的 argv 表是野指针，busybox 拿不到 `-c`）。修在 c6 `07d73b8`：带重定位的段发射成 packed struct 的静态初始化，wasm 仍走构造函数 | c6 仓库 `regression.sh llvm-static-data` |
| ✅ M12-2 自己敲命令（交互式 shell） | `make run-x86-alpine-shell`（`ALPINE_INTERACTIVE=1` → `-DC6OS_ALPINE_INTERACTIVE`，裸 `/bin/sh`）。**关键修复**：`lx_proc_poll` 以前空转 4096 轮就返回 0，而 busybox 的 `read` 内置命令是"先 poll 再 read"，拿到 0 就当 stdin EOF —— 提示符一出来 shell 就退出；改成超时为负真阻塞、为正按 `port_cycles()` 到点。`linux/tty.c` 让 `TCSETS` 的 `ICANON`/`ECHO` 生效（raw 模式字节直通，lineedit 自己回显，双回显消失） | `make run-x86-alpine-shell` → `/ #` 后敲 `ls /`、`uname -a`、`cat /etc/alpine-release` 都有输出 |
| ✅ M60 交互式下的 `ping` / Ctrl-C | 三个叠在一起的坑，修完 `ping 8.8.8.8` 能一直发包、Ctrl-C 能停下它：<br>① `-serial stdio` 让 QEMU 自己接管宿主终端的 Ctrl-C（host tty 的 ISIG 被清掉），一按 ^C 变成 `qemu: terminating on signal 2`，客户机收不到 —— 改用 `-serial mon:stdio`（0x03 原样转给串口，Ctrl-A X 仍可退 QEMU，**不能**再加独立的 `-monitor none`）。<br>② 自旋等待里没人跑定时器：busybox ping 靠 `setitimer(ITIMER_REAL)` 发下一个包，它在 `recvfrom` 里自旋，闹钟永远不响 → 只发一个包、之后一直刷 `recvfrom: Resource temporarily unavailable`。新增 `lx_proc_wait_tick()`（走闹钟 + 泵串口）挂到 socket 自旋、`poll`/`select`/`epoll_wait`、`tty_read` 的等待循环上。<br>③ `Ctrl-C` 以前只回显 `^C` 不发信号。现在 `tty.c` 按 ISIG 语义给前台进程组发 SIGINT（`tcsetpgrp` 的 `g_fore`，没有就当前进程组），Ctrl-\\ 发 SIGQUIT；`tty_read` 也能被信号打断（返回 `-EINTR`）。<br>**顺带修的真 bug**：`linux/sig.c` 的 `rt_sigframe` 对齐错了 —— x86-64 的 handler 入口必须 `RSP%16==8`（相当于被 `call` 压过返回地址）、`ucontext%16==0`。原来 `base = (sp-128-1280) & ~15` 得到 `%16==0`，musl 函数序言一 `movaps` 就 `#GP` → SIGSEGV。表现为"ping 收到第一个应答后崩"，其实是信号帧没对齐，跟网络无关。 | `make run-x86-alpine-shell` → `ping 8.8.8.8` 连续多行应答；Ctrl-C 断掉 ping 并打印 `--- 8.8.8.8 ping statistics ---` 回到 `/ #`，QEMU 不退；Ctrl-A X 才退 |
| ✅ M61 `exit` 真正关掉 QEMU | 报的是"`ping 114.114.114.114` 卡死、exit 退不出"。实测 ^C 能在 0.4 秒内打断 ping（M60 已生效），真正的问题是：shell 里 `exit` 后所有进程退出，内核只走到 `port_panic_halt()` 的 `hlt` 死循环 —— guest 打印"所有进程都已退出，内核停在这里"就停住，**QEMU 进程不退出**，宿主终端不返回，看起来就是"退不出"。新增 `port_qemu_exit()`：x86 写 `isa-debug-exit` 端口 0x501 让 QEMU 真正关机再兜底 `hlt`；其它 port 等价于 `port_panic_halt`。`linux/proc.c` 三处"所有进程都已退出"改用它（panic 路径不动）。`Makefile` 只给交互式 `run-x86-alpine` 加 `-device isa-debug-exit`（批处理 check-* 没这设备，写端口是无害 no-op，行为不变）。 | `make run-x86-alpine-shell` → `ping 114.114.114.114` → Ctrl-C 回到 `/ #` → `exit` → QEMU 进程退出、回到宿主终端（退出码 1 是 isa-debug-exit 预期值）|
| ✅ M62 Alpine 主机名 `ping` | 报的是 `ping qq.com` 失败：网关、`8.8.8.8` 都通，`nslookup google.com 10.0.2.3` 也通，但验收脚本显式给了 DNS 服务器，掩盖了 Alpine minirootfs 没有 `/etc/resolv.conf` 的事实 —— musl 的 `getaddrinfo` 找不到 nameserver，主机名直接 bad address。`$(ALPINE_CPIO)` 打包前给 rootfs 写 `nameserver 10.0.2.3`（slirp DNS），并在 check-alpine-net 脚本与断言里加 `ping -c 1 qq.com`。 | `make check-alpine-net` 全绿（`PING qq.com (112.60.14.252) ... 1 packets received` + `net-ping-host-ok`）；`make run-x86-alpine-shell` → `cat /etc/resolv.conf` 有 nameserver、`ping qq.com` 拿到应答。<br>后续补强：`resolv.conf` 独立成 make 目标（FORCE + cmp，仅缺失/内容不同才写），否则旧构建树里已存在的 full.cpio 不会因配方更新而重打包，仍带着没有 DNS 的 initramfs；该文件还依赖 busybox 解包，避免并行 make 下被 rootfs 的 `rm -rf` 抹掉。 |

| ✅ M12-4 cd 真的换目录 | `LX_SYS_chdir` 原来跟 setsid/umask 一起是空操作（直接回 0），`getcwd` 恒回 `/`，相对路径在 `fs.c` 里直接当根路径查 —— 所以 `cd /bin; ls` 列的还是 `/`。现在 `fs.c` 有 `g_cwd` + `path_()`（相对路径先拼 cwd 再归一化，openat/statat/access 三处入口都走它），`lx_fs_chdir` 校验目录后更新 cwd，`getcwd` 回真实路径；cwd 跟进程走（`LxProc.cwd[]`，切进程换指针、fork 继承）—— 不然 `top` 的 `chdir("/proc")` 会漏给父 shell | 交互式下 `cd /bin` → 提示符 `/bin #`、`pwd` 回 `/bin`、`ls` 列 /bin；`cd ..` → `/` |
| M12-3（延伸，未做） | 挂载点本身的 `stat`/`readdir`（`ls /data` 报 No such file，但 `echo x > /data/x`、`cat /data/x` 正常）；`sendfile`（`nr=40` 仍是 ENOSYS）；`ls /` 的 ANSI 颜色直接透传，没做终端能力判定 | — |

**M12 验收**：

- `make check-alpine` —— Alpine minirootfs 从 ISO 起机，`sh -c` 脚本跑完（`uname -a`、
  `ls /`、写 `/data` 再读回），且宿主侧在数据盘镜像里能看到 `m12.txt`。
- `make run-x86-alpine-shell` —— 起来就是 Alpine 的 `/ #` 提示符，自己敲命令；
  `exit` 或 Ctrl-D 退出，qemu 用 Ctrl-A X 关。**Ctrl-C 是给客户机的**（打断前台
  程序，比如 `ping`），不是关 QEMU 的；两种"退出"分别对应 `Ctrl-A X` 和 `exit`。

## M13 Linux ABI 完整支持（Tier 3+）

设计见 `docs/linux-abi-complete.md`。目标：Alpine 用户态程序"功能完整正确"，
先补 LiteOS 兼容内核面（内存/进程/fd/VFS/信号/时间/设备/proc）的结构性缺口，
再补 Linux ABI 的 syscall 与语义。T4（namespace/cgroup/seccomp）明确不做。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ M13-0 设计稿 | 现状实测缺口矩阵、对象模型（OsAs/OsVma/OsFile/OsWaitQueue）、M13–M20 里程碑与风险 | `docs/linux-abi-complete.md` |
| ✅ 基础设施 | 干净树上 `dyn-disk.img` 无规则：补文件目标 + order-only 依赖，L5–L8 可回归 | `make check-linuxabi-l5..l8` |
| ✅ M13-1 页框生命周期 | PMM 引用计数（动态表，不占内核镜像）；`port_as_destroy/unmap` 五层真回收；`MAP_FIXED` 先 unmap；`mprotect` 真改 PTE；AS 引用计数（线程组共享，最后退出才拆）；内核 BSS 不得越过 0xA0000（链接期 ASSERT） | ✅ `check-linuxabi-m13`：300 轮 AS 建/拆/改权限/覆盖映射后 `free_kb` 精确回基线（257888→257888） |
| ✅ M13-2a COW fork | `port_as_copy` 改写时复制（PTE 软件位 `PTE_COW=1<<9`，置 COW 必清 W）；#PF 经 `port_pf_resolve` 私有化；`mprotect` 前先拆 COW；`port_as_user_range_ok` 视 COW 为可写；wait4 的 pid 按 int 符号扩展（B16） | ✅ `check-linuxabi-m13b`：48MB×6 次 fork（深拷贝必 OOM），父子写隔离正确 |
| ✅ M13-2b-1 内核堆 | `port_kmalloc/kfree`：页级 slab（7 类 32B–2KB，元信息全在页头，`.bss` 只留 7 个类头指针）+ 连续页大对象整块还页；新增 `port_phys_alloc_pages/free_pages/dmap_base` | ✅ `check-linuxabi-m13` 扩用例：同类对象不重叠、大对象释放后 `free_kb` 回升、释放后可再分配 |
| ✅ M13-2b-2 VMA 层 | `linux/vma.c`：每 AS 有序链表（find/add/remove/protect/free_all，匿名相邻段自动合并）；AS 销毁经 `port_as_set_free_hook` 回调释放；ELF 段/栈/mmap/munmap/mprotect 全部记账 | ✅ 回归 L4–L8/M9/M13/M13b 全 PASS（修掉拆段"倒挂区间"与"砍头部不生效"两个 bug） |
| ✅ M13-2b-3/4 按需分页与验收 | 惰性 anon mmap（只记账）；#PF not-present → `lx_vma_fault` 补零页 / 栈向下增长（8MB 窗口）；`port_as_map_zero` 先清零再挂表；munmap 先作废记账再还页、brk 收缩真还页；msync 按 VMA 覆盖；`lx_user_ok` 对惰性页先补页再校验 | ✅ `check-linuxabi-m13c`（256MB mmap、未触碰页 mprotect、munmap 后再映射、4.8MB 深递归）+ `check-linuxabi-m13` 内核侧记账（64MB 惰性 VMA 只降 ≤64KB，销毁后回升） |
| ✅ M13-3 资源动态化 | fd 表 → `LxFdTab` 对象（线程组共享、fork 复制、倍增至 1024）；进程表 → `LxSlot` 数组 + 每进程 kmalloc 内核栈（倍增，撤掉 `LX_MAX_PROC=8`）；管道 → `LxPipe` 内核堆对象 + 4KB→64KB 渐扩环缓冲（撤掉 8 个/4KB）；信号表 32→64（`SIGRTMIN` 不再越界）；execve 的 argv 区 1KB→128KB 且改走内核堆；`write/writev` 按 node 而不是 fd 号判控制台 | ✅ `check-linuxabi-m13d`：单进程拿满 1000 个 fd 并逐个可用、关掉后槽位回收（3 轮）、32 线程共享计数 + mutex 全对、单次 64KB 管道读写逐字节一致、40 个管道并发建 |
| ✅ M14 进程/信号/exec | B1–B14（已覆盖部分）：setpgid 分派 + pgid/sid 字段、wait4 选项 `WNOHANG/WUNTRACED/WCONTINUED` + `pid<=0`、envp/shebang/CLOEXEC、64 信号 + stop/cont 状态机 + 精确 SIGCHLD si_code + 进程组广播 + TIOCSPGRP/TIOCGPGRP、EINTR/`SA_RESTART`、SIGPIPE（写前检查）、`alarm`/`clock_nanosleep`、fcntl 真语义、readv/dup3；修 SIGCONT 按 pid 匹配、setpgid 会话首进程误判、signal frame 旧 rax/永久屏蔽 mask 三个真 bug | ✅ `check-linuxabi-m14`：11 项（进程组/SIGPIPE/WUNTRACED/WCONTINUED/tcgetpgrp/EINTR/SA_RESTART）全 PASS；全量回归无回归 |
| ✅ M15 VFS/设备 | `*at` 的 dirfd 相对路径（B7，含 AT_FDCWD 符号/零扩展两种兼容）+ 挂载点 stat/access 可见（B8）；写类 mkdir/rmdir/unlink/rename/truncate/ftruncate/chmod 接内核 `LOS_Fs*`；属性类 statfs/fstatfs（x86-64 120B 布局）、utimensat；devfs `/dev/null/zero/full/urandom` 按 fd 分发。修 AT_FDCWD 零扩展导致 `ls:.` ENOTDIR、VFS block 提前 #endif、statfs 号 137/138 三处坑 | ✅ `check-linuxabi-m15`：`tests/linux/m15fs.c` 全项 PASS（写类/*at/挂载点/statfs/devfs）；全量回归无回归。遗留：ops 分发表/符号链接 /*at 深语义、ramfs 动态化归后续 |
| ✅ M16 事件/时间 | select/pselect6（复用 poll_events_ + fd_set 位图转换，timeval/timespec → ms）；eventfd2（`LxEfd` 堆对象表 + read/write/poll 计数语义 + wake_all）；gettimeofday/clock_getres/clock_settime（与 clock_gettime 同源假时钟，settime 返 EPERM）。修 eventfd 首次分配被 `\|\|` 短路跳过的 bug | ✅ `check-linuxabi-m16`：`tests/linux/m16ev.c` 全项 PASS（select/pselect/eventfd/时间）；全量回归无回归。遗留：epoll/eventfd 阻塞语义完整版、真正墙钟/RTC 归后续 |
| ✅ M17 终端/proc | procfs 最小集：`LxProcFile` 虚拟文件层（内核堆缓冲，不占 VFS），覆盖 /proc/{meminfo,uptime,cpuinfo,stat,self/*,PID/*} + /proc 目录 getdents；无 snprintf 用自造 pcat_/pnum_；TIOCSCTTY 补上（单全局 tty 模型下 fd 0/1/2 返回 0）。修 getdents dirent64 reclen 少算 NUL 对齐、fstat 拿目录 fd 的 LX_FD_ROOT 哨兵当数组下标两处 #PF | ✅ `check-linuxabi-m17`：`tests/linux/m17proc.c` 全项 PASS（proc 文件/self/目录列举/stat/TIOCSCTTY）；全量回归无回归。遗留：真 per-process ctty、procfs 完整 ps 字段、sysfs 归后续 |
| ✅ M18 网络 | linux/socket.c 把 socket 族 syscall 映射 LiteOS SAL：LX_FD_SOCK 复用主 fd 表（node=SAL sd，dup/close/fork/CLOEXEC 自动正确）；socket/bind/connect/listen/accept/send/recv/sendto/recvfrom/setsockopt/*/shutdown 全覆盖；proto=0 默认值 + sockaddr 端口/IP 字节序转换；C6OS_NET=0 零侵入（桩返 EAFNOSUPPORT）。修 fd 槽用 get 写入、IP 小端组装误走 ARP 两处坑 | ✅ `check-linuxabi-m18`：`tests/linux/m18sock.c` UDP 环回全项 PASS；全量回归无回归。遗留：TCP 阻塞/DNS/getaddrinfo/AF_UNIX/sendmsg iovec 归后续 |
| ✅ M19 验收矩阵 | 未修改的动态 busybox applet 矩阵（fork+execve + pipe 收集输出）：echo/cat/uname/id/true/false/date/free/df/ps/head/wc/env/pwd/mkdir/rmdir。暴露并补 sendfile(40)/getgroups(115)/sysinfo(99) ENOSYS + /proc/mounts；修验收脚本误报 PASS、procfs 数组越界、sendfile 内核缓冲读写路径 | ✅ `check-linuxabi-m19`：14/14 applets PASS；全量回归无回归。未覆盖：真 pty/控制终端、完整 procfs 字段、DNS/getaddrinfo、AF_UNIX、musl libc-test 全量 |
| ✅ M20 epoll | 复用 M16 poll_events_/等待队列：`LX_FD_EPOLL` fd kind + `LxEpoll` 注册表对象（close 释放）；epoll_create1(291)/ctl(233)/wait(232) 接 syscall 分派，x86-64 `epoll_event` 12B 布局、水平触发、ERR/HUP 总报 | ✅ `check-linuxabi-m20`：`tests/linux/m20epoll.c` 39/39 checks PASS（eventfd/管道/超时/多路/ctl 错误码）；全量回归无回归。遗留：ET/ONESHOT、epoll_pwait、signalfd、真 pty、DNS/AF_UNIX |
| ✅ M21 timerfd | `LX_FD_TIMERFD` fd kind + `LxTimerFd` 对象表；timerfd_create(283)/settime(286)/gettime(287)，x86-64 `itimerspec` 32B 布局（interval@0/value@16）、相对/绝对/周期，复用 port_cycles 假时钟；到期检查挂 alarm_check 两个调用点，read/poll/epoll 全接入；单进程 poll 窄条件自旋不影响 stdin 立即 EOF | ✅ `check-linuxabi-m21`：`tests/linux/m21timerfd.c` 25/25 checks PASS（单次/周期/读清零/poll 到期/停表）；全量回归无回归。遗留：真 pty、DNS/AF_UNIX |
| ✅ M22 signalfd | `LX_FD_SIGNALFD` fd kind + `LxSignalFd` 对象表（8B sigmask + 64 项环形队列）；signalfd4(289) fd=-1 新建/fd>=0 改 mask（兼容 -1 零扩展）；`lx_sig_send_one` 投递前 divert 到队列并吞掉信号，mask 外照常；read 128B `signalfd_siginfo`、poll/epoll 报 POLLIN。事件循环三件套（epoll/timerfd/signalfd）收齐 | ✅ `check-linuxabi-m22`：`tests/linux/m22signalfd.c` 20/20 checks PASS（新建/kill→read/mask 外信号走 handler/poll/EAGAIN）；全量回归无回归。遗留：真 pty、DNS/getaddrinfo、AF_UNIX |
| ✅ M23 sendmsg/recvmsg | socket 面补 sendmsg(46)/recvmsg(47)：x86-64 msghdr 56B 布局，≤64 段/≤64KB iovec 展开到内核堆中转缓冲一次 SalSend/Recv（UDP 单数据报），recvmsg 分散回填 + msg_name 来源透传 + control/flags 归零；ancillary 暂忽略，C6OS_NET=0 零侵入桩 | ✅ `check-linuxabi-m23`：`tests/linux/m23msg.c` 19/19 checks PASS（UDP 环回多 iovec 重组/来源/带 name sendmsg）；全量回归无回归。遗留：真 pty、DNS/AF_UNIX、ancillary |
| ✅ M24 DNS/socket ABI | 分层实测（数字/hosts/手写 DNS/glibc getaddrinfo）定位内核 socket ABI 缺口并修：①send 外部成功 SAL 返 0→Linux 必须返字节数；②未 bind UDP 首次 send 自动分配临时端口；③socket type 屏蔽 SOCK_CLOEXEC/NONBLOCK 标志；④轮询网卡泵接 poll/select 等待循环 + send/recv 重试；⑤socket 就绪判定改用真实 SalPoll；⑥内核入口 NetIfUp+link-up+ARP 预解析；initramfs 带 resolv.conf/hosts/nsswitch+NSS 模块 | ✅ `check-linuxabi-m24`：10/10 checks PASS（数字解析/getnameinfo/hosts/手写 UDP DNS 查询 40B 应答 QR 位）；全量回归 L2–L8/M9/M13–M19/M20–M23/check-{sal,udp,tcp}/alpine 无回归。观测项：glibc getaddrinfo(真名) 仍 EAI_NONAME（NSS resolver 细节，目标 musl 路径不同） |
| ✅ M25 AF_UNIX socket | linux/afunix.c 新 fd kind LX_FD_UNIX（复用主 fd 表），不侵入 SAL/C6OS_NET：UnixSock 对象表（path/peer/type + 8×4KB 环形接收队列），socket/bind/connect/sendto/recvfrom/close + sockaddr_un 布局；按路径查对端、重复 bind EADDRINUSE、不存在 ECONNREFUSED、NONBLOCK EAGAIN；!C6OS_NET 桩段也路由 AF_UNIX；顺带 boot16 加 dap5 破 382 扇区加载上限 | ✅ `check-linuxabi-m25`：`tests/linux/m25unix.c` 23/23 checks PASS（双端 bind/connect/send-recv/错误码/EAGAIN）；全量回归 L2–L8/M9/M13–M24/check-{sal,udp,tcp}/alpine 无回归。遗留：STREAM 真字节流边界、SCM_RIGHTS、抽象名字空间、真 pty |
| ✅ M26 统一回归入口 | `check-linuxabi-all` → `tools/check-linuxabi-all.sh`：按依赖顺序跑 L1–L8/M9/M13–M25/check-{sal,ip,ping,udp,tcp}/alpine，单项失败不中断+末尾汇总，每项后清 qemu 残留；新增里程碑只需加一行 | ✅ `make check-linuxabi-all` 全绿（验收时 30 项，纳入 M27 后 31 项）。剩余缺口清单：真 pty、AF_UNIX STREAM/SCM_RIGHTS、glibc NSS DNS 细节 |
| ✅ M27 musl libc-test functional | vendor 上游 libc-test（commit 18e2849）到 `tests/linux/libctest/`；筛 18 个宿主 PASS 的纯计算/字符串/搜索/数值测试，动态链接共享 libc 打进 initramfs `/lt/`，`tests/linux/m27libctest.c` runner fork+execve 逐个跑；专用内核入口放宽 initramfs 到 0x3c0000 | ✅ `check-linuxabi-m27`：17/17 PASS（string 系列/qsort/setjmp/snprintf/search 系列/strtod/strtof/udiv/wcsstr）；`check-linuxabi-all` 纳入后 31 项。豁免：mbc/locale/stdio/pthread/ipc/DSO/math（宿主亦失败或由专门测试覆盖） |
| ✅ M28 Alpine 程序冒烟 + ABI bug | musl busybox 冒烟（独立 apps.iso）暴露并修三个真 bug：①`pipe(2)`(nr22) 把 rsi 残留当 pipe2 flags → musl ash 外部管道全废；②`lx_proc_close` 对 LX_FD_VFS 没调 lx_fs_close → FAT 文件句柄泄漏 "Out of memory"；③dup2 目标未清 CLOEXEC（违反 Linux 语义） | ✅ `check-alpine-apps` PASS（cat/tar + /data FAT 读写 + 句柄回收），纳入统一回归 32 项；关键回归 L1/L5/M9/M13/M14/M15/M18/M19/M23/M25/alpine 无回归。已知限制：musl ash 外部命令管道数据不稳、gzip 挂起、sort/grep 行为不稳（glibc busybox 下正常） |

## OCI 变现主线：镜像 → 微虚机 + runtime shim（O1–O6）

设计见 `docs/oci-microvm-design.md`。定位：**容器照旧、镜像照旧，换掉"跑它的是什么"**；
namespace/cgroup/overlayfs/seccomp 明确不做，隔离边界交给 VMM。与 M13–M19 正交：
T 线（linux-abi-complete）决定"镜像里的程序能跑多远"，O 线决定"镜像怎么变成一台机器、客户怎么用"。

| 任务 | 细节 | 验收 |
|---|---|---|
| ✅ O0 设计稿 | 商业靶心与三条候选路取舍、bzImage 引导契约、镜像容器格式、可写语义、I/O 与设备模型、shim 支持度矩阵、O1–O6 里程碑 | `docs/oci-microvm-design.md` |
| O1 bzImage 壳 | `port/x86_64/bzkern.S`（最小合法 bzImage：setup header + 32 位入口）+ `boot_params` 解析（e820/cmdline/mem → `0x7000`）+ 心跳行；`make x86-bz` | `make check-oci-boot`：`qemu -M microvm -kernel c6os-bz.bin`（无 BIOS、无 cdrom）起机并打印 `c6os bzkern: e820=` |
| O2 shim v0 | `tools/c6r.py`：OCI bundle → cpio → qemu microvm → 串口流 → `C6EXIT` 解析；容器模式 pid1（不吞信号、退出即关机）；`/etc/c6os.json` manifest | `make check-oci-runtime`：不依赖 docker daemon，自造 bundle 断言 stdout + 退出码（含 `exit 7`）；`make run-oci-docker` 手工验 `docker run --runtime=c6r` |
| O3 设备面与持久化 | virtio-blk（mmio）+ >32 MB 只读 FAT 卷；virtio-net + `ip=` + slirp `hostfwd`；`--writable` 构建期重映射；摘要缓存（判据：缓存命中 create ≤ 20 ms，达不到才换 Go）| `make check-oci-dev`：大 rootfs 从只读卷起机、guest ping + 内核 TCP、`--writable` 重启后还在 |
| O4 生命周期 | ctl 通道（第二串口/vsock）+ SIGTERM 优雅退出 + 超时强杀；`-i`/`-t`；`C6READY`/`C6LOGLEVEL` 控制行 | `make check-oci-lifecycle`：stop 3 s 内优雅退出，无 handler 5 s 强杀 |
| O5 后端矩阵与性能 | `--backend qemu-microvm\|cloud-hypervisor\|firecracker`；`tools/perf-oci.sh` 冷启动预算（端到端 ≤120 ms，fc 类 ≤60 ms）| `make check-oci-backends`、`make perf-oci` |
| O6 生态接口 | `containerd-shim-c6-v2`（ttrpc create/start/delete/kill/stats，exec 明确拒绝）+ K8s `RuntimeClass: c6` | `make check-oci-containerd`（有 containerd 手工验，否则 mock ttrpc 自测）|

## M21 Linux ABI 平台无关化 + MaixCam 裸机点亮（设计稿已出）

设计见 `docs/archive/linux-abi-portable.md`（分层与 `lx_abi` 契约）和
`docs/archive/maixcam-bringup.md`（SG2002/C906 启动链、特权模型、外设矩阵、V0–V9）。
x64 与 wasm 两个 Linux ABI 的公共层（`lx/` + `osal_*` 服务面 + `abi/uapi`）
见 `docs/archive/linux-abi-osal-design.md`；其 P0 要求先修基线（`--emit-ctu`、
`user` 对象表补 `ptrace.o`、带 wasm32 的 c6c）。
一句话：把 `linux/` 拆成「ABI 无关语义核心 `lx/`」+「每架构一份 `abi/<abi>/`」，
先以 x86 零变化落地，再新增 `abi/rv64-linux` + `port/rv64virt`（qemu 门禁），
最后上 MaixCam 大核裸机。在 RV64 大核上跑 x86-64 机器码不存在（不做解释器）。

| 任务 | 细节 | 验收 |
|---|---|---|
| A1 平台无关化 | `lx/` + `abi/x86_64-linux/`；帧对核心不透明；syscall 号表化；`stat`/`sigframe`/`auxv`/布局常量外移；`port_user_enter/return` 归 port | `make check-linuxabi`（L1）+ `check-linuxabi-l2..l8` + `-m13` + `check-alpine` 输出与改动前逐字一致；`make check-all` 绿；`C6OS_ABI=none` 时 `make s3` 体积不变 |
| A2/A3 rv64 后端 | `port/rv64virt`（qemu `-M virt`）+ `abi/rv64-linux`（Sv39、`ecall`、asm-generic `stat`、riscv `sigframe`、`tp` TLS、FP 扩展区） | `check-abi-rv64-l2..l8` 逐条 PASS（静态/动态/信号/线程/抢占） |
| A4 FP 上下文 | `copy_ext` + `mstatus.FS`；新增 `tests/linux/fpthr.c` | 浮点密集 4 线程 + 信号嵌套计数正确 |
| A5 门禁二维化 | `C6OS_ABI`、`C6OS_PORT_ARCH`、`tools/chk-abi.sh`、`make check-layering`（`lx/` 禁 x86 寄存器名） | 负测试：x86 ABI + rv64 port → 解析期 error |
| V0 启动接管 | 方案 B（保留厂商 FSBL+OpenSBI+U-Boot，我们的镜像当 payload）；串口/tick/GPIO | 串口 banner + 内存图 + `tick=1000/s` ±1% |
| V1–V2 存储 + 板上 ABI | SD/FAT；U 态 + 静态 rv64 ELF + busybox `sh` | `PASS: maixcam V2`；`sh -c 'echo hi > /data/x; cat /data/x'` → `hi` |
| V3–V7 外设 | DSI/ST7701 屏 + `fb0`；触摸 `input0`；I2S 音频；以太网接 SAL；CSI 抓帧 + 屏上预览 | 各级 `check-maixcam-vN` 或明确现象 |
| 明确不做 | **WiFi/BLE、硬件编解码(VPU)、NPU、ISP(3A)** 四项：需厂商固件与编译器，即使 Linux 侧也是闭源 `.ko` + 固件 | 写进文档，不再评估 |
| V8/V9（可选） | Alpine 全量矩阵上板；V9 切方案 A（M-mode 内核、无 OpenSBI） | V0–V8 不退，仅 `port/sg2002` 内变化 |

## Linux ABI GUI + Chrome（G0–G8，设计稿已评审）

设计见 `docs/linux-abi-gui-chrome.md`。目标：在 x86_64 Linux ABI 上让未修改的
Alpine Chromium 跑起来——先 headless（C1），再 fbdev + kiosk 上屏（C2），最后
最小 Wayland 合成器（C3/C4）；GPU/WebGL/sandbox/X11 明确不做。
**TDD 规则：每个里程碑第一个提交只加失败测试（RED），第二个提交实现（GREEN），
`check-linuxabi-gN` 在实现前必须能在当前树跑出明确的 `FAIL:`；验收数字写提交信息。**
施工分支：`feat/linux-abi-gui-chrome`（独立于 `main`，全部 G 线测试并入
`tools/check-linuxabi-all.sh` 后才合并）。

| 编号 | 任务（★ = 测试先行，必须先红） | 产出 | 验收 | 状态 |
|---|---|---|---|---|
| G0 运行底座 | ★G0-1 `sysinfo`/`/proc/meminfo` 真实内存（现固定 24 MB）；★G0-2 initramfs 节点 >1024（现 `FS_MAX_FILES=1024` 静默丢弃）；★G0-3 chromium rootfs 加载（现无 chromium）；实现：PMM 支持 8 GB 物理地址空间（E820 含 4 GB 以上、DMAP 按 RAM WB/MMIO UC）、`LxNode` 动态表 + 哈希、第二块 raw cpio 盘 + `os_blkdev`、512 MB `/data`、rootfs init 建 `/dev/shm`/`/run/user/0`、`x86-chrome-rootfs` 目标 | `tests/linux/g0sysinfo.c`、`g0proc.c`、`g0nodes.c`、`tools/check-linuxabi-g0.sh` | `make check-linuxabi-g0`：guest 里 `chromium --version` = 131.x；sysinfo totalram ≥ 2.9 GB；initramfs 节点 >10k | 已完成（G0/G0-4 PASS） |
| G1 Headless Chromium | ★G1-1 futex 按地址/超时/bitset（现 `lx_futex` 唤醒所有阻塞进程）；★G1-2 memfd_create + MAP_SHARED + fork（现 ENOSYS/私有拷贝）；★G1-3 mremap/madvise（现 ENOSYS/空操作）；★G1-4 文件 mmap 零拷贝（现逐页分配+pread 拷贝）；★G1-5 1 TB PROT_NONE 保留；★G1-6 TCP/SAL 扩容；★G1-7 POSIX 记录锁；★G1-8 `--headless=new --dump-dom`；实现：重写 futex + robust list、`LxShm` + seals + `/proc/self/fd`、`mremap/madvise`、cpio 4 KB 对齐 + 直接映射、procfs 真实 meminfo/cpuinfo/maps（动态缓冲）、prctl comm、ns 级 clock、TCP/SAL socket 扩容、`fcntl` 记录锁 | `tests/linux/g1futex.c`、`g1shm.c`、`g1mremap.c`、`g1filemap.c`、`g1map.c`、`g1sock.c`、`g1fcntl.c`、`tools/check-linuxabi-g1.sh` | `make check-linuxabi-g1`：futex 16 线程/共享内存 fork/mremap 全 PASS；dump-dom 含 `<h1>` | 已完成（check-linuxabi-g1 PASS） |
| G2 fb0 + evdev | ★G2-1 `/dev/fb0` ioctl+mmap（现 ENOENT）；★G2-2 `/dev/input/event0` read/poll（现 ENOENT）；★G2-3 QEMU `screendump` 像素校验；★G2-4 i8042 `sendkey` 收到 KEY_A；实现：`OsFileOps`+`LxDev`、fb0（FBIOGET_VSCREENINFO/FSCREENINFO/FBIOBLANK + `C6FBIOFLUSH`）、`PTE_DEV`/UC 映射、evdev 环形队列、x86 VBE 模式、i8042 IRQ1/IRQ12 | `tests/linux/g2fb.c`、`g2evdev.c`、`tools/check-linuxabi-g2.sh`、`port/x86_64/fb.c` | `make check-linuxabi-g2`：色块像素校验 + KEY_A | 已完成（check-linuxabi-g2 PASS） |
| G3 kiosk：Chrome→fb0（C2） | ★G3-1 CDP NUL-JSON/base64 单元（`tests/host/t_cdp.c`）；★G3-2 JPEG 解码单元；★G3-3 端到端 screencast；实现：`user/c6chrome-display`（`--remote-debugging-pipe`、Page.startScreencast、Input.dispatch*）、evdev→CDP 输入映射、Chrome 生命周期管理 | `user/c6chrome-display.c`、`tests/host/t_cdp.c`、`tools/check-linuxabi-g3.sh` | `make check-linuxabi-g3`：screendump 页面中心为预期色；sendkey 后变色 | 部分（host CDP/PNG PASS；guest 显示待接） |
| G4 最小 Wayland 合成器 | ★G4-1 `wl_demo` 客户端连不上 socket（现无合成器）；★G4-2 surface commit/frame callback；★G4-3 screendump 像素；实现：`user/c6wl`（自包含 Wayland wire protocol，不链接 libwayland-server/pixman；wl_compositor/wl_shm/wl_output/wl_seat/xdg_shell）、自写 ARGB 合成、fb0 后端、evdev 输入、`XDG_RUNTIME_DIR`/socket | `user/c6wl/*`、`tests/linux/wl_demo.c`、`tools/check-linuxabi-g4.sh` | `make check-linuxabi-g4`：wl_demo 纯色 + 移动方块像素校验 | 已完成（host PASS；guest `make check-linuxabi-g4-guest` PASS，800x600 screendump 像素校验。2026-11-28 的 `iretq` #GP 回归已修：根因是 `port_linux_arch_init` 把 STAR 的内核 CS 写进了 lo 的 bits 19，导致 STAR[47:32]=0，每次 `syscall` 内核都跑在 CS=0，syscall 上下文里再出错要 iretq 回 CS=0 就 #GP(0) 连锁三重故障） |
| G5 Chrome on Wayland（C3/C4） | ★G5-1 Chrome `--ozone-platform=wayland` 启动；★G5-2 sendkey/mouse 输入；★G5-3 30 min 长稳 + RSS；实现：Chrome Wayland 适配、合成器兼容、V8/renderer 内存调优 | `tools/check-linuxabi-g5.sh`、`tools/check-linuxabi-g5-long.sh` | `make check-linuxabi-g5`：窗口显示 + 输入改 DOM + 30 min 无崩溃、RSS 回基线 ±10% | 进行中：c6wl 协议 P0 已补齐（`make check-linuxabi-g4` + `check-linuxabi-g4-guest` 均 PASS）；guest 侧已接 `C6OS_G5` kScript（`g5-ready`/`g5-rss=`/`g5-done`），`make x86-g5`/`x86-g5-run` 产出专用 ISO；AF_UNIX 补了 SO_PASSCRED→SCM_CREDENTIALS，crashpad 的 missing/invalid credentials 已消除。**剩余阻塞：** Chrome 131 的 renderer/zygote 子进程在启动后立刻在 chromium 文本段 `0x8663a91` 执行 `int3`（SIGTRAP，栈上同时有 canary 和 0xAA 毒值，形如 `__stack_chk_fail`/CHECK），browser 随后也 `int3`；`c6mmtest` 已证明文件页映射本身正确（3361 页逐页比对 OK），所以是 Chrome 自身状态/堆被破坏或它依赖的某个 syscall 语义不对；另外 `ptrace` 仍是 ENOSYS，crashpad 无法 attach 取堆栈 |
| G6 性能收口 | ★G6 基线脚本先输出超标数字；实现：文件 mmap 零拷贝命中率 >90%、启动 ≤60 s、首帧 ≤30 s、Chrome 常驻 ≤1.5 GB、TCP 256 socket 压测 | `tools/perf-linuxabi-g6.sh` | `make perf-linuxabi-g6` 全阈值达标 | 未开始 |
| G7 DRM/KMS（可选） | `/dev/dri/card0` + dumb buffer + ADDFB2/SETCRTC/PAGE_FLIP；只作为合成器后端，不做 Chrome ozone-drm/GBM/EGL | `user/c6wl` DRM 后端、`tools/check-linuxabi-g7.sh` | `make check-linuxabi-g7`：page-flip 不撕裂 | 未开始 |
| G8 S3/MaixCam 复用（可选） | 把 fb0/evdev 的 `OsFileOps` 接到 `port/s3/panel.c`（RGB565、`C6FBIOFLUSH`）；仅裸机 GUI / MaixCam rv64 ABI，Chrome 不上 S3 | `port/s3/fb.c`、`tests/linux`（板级） | 屏上 fb0 写像素 + `t_s3_gui` 等价用例 | 未开始 |

依赖：G0 → G1；G2 可与 G1 并行；G3 依赖 G1+G2；G4 依赖 G2；G5 依赖 G4；
G6 在 G1/G3/G5 之后；G7/G8 独立可砍。详细任务拆分、ABI 结构、代码证据见
`docs/linux-abi-gui-chrome.md` §3–§8。

## 风险与依赖

| 风险 | 影响 | 缓解 |
|---|---|---|
| FPU 无软浮点开关（实测） | 切换帧变大、开销增加 | 陷阱帧固定保存 f0–f15/FCR/FSR；M8 可做惰性保存 |
| 屏型号/引脚未知 | M7 阻塞 | `make s3-info` 清单；RDDID 探测；找卖家资料 |
| USB-Serial/JTAG 控制台寄存器细节 | M0 控制台 | 以 IDF `usb_serial_jtag_ll.h` 为准；UART0 兜底 |
| ROM 保留 DRAM 区域 | 启动即崩 | 以 `soc.h` 边界为准，栈放 DRAM 顶并留 4KB |
| 无 qemu-system-xtensa | S3 只能真板验证 | L1–L3 覆盖逻辑；上板阶梯逐步验收 |
| 原厂 flash 被覆盖 | 无法恢复 | P0-4 先备份，写进 `make flash` 前置检查 |

- 2026-11 追加：`_bss_start` 原先未 4 字节对齐（`0x3FCE309B`），`start.S` 的清零循环会触发
  Xtensa 对齐异常；链接脚本已给 `.data/.bss` 加 `ALIGN(16)`。栈顶原 `0x3FCFF000`
  超出 S3 480KB DRAM（`0x3FC88000+0x78000=0x3FCF8000`），已改 `0x3FCEF000`。
- 入口/阶段标记实验：RTC STORE0 预置 `0xBEEF` 后复位仍为 `0xBEEF`，未见应用写入；
  物理 RESET 后 USB 设备直接消失（dmesg `USB disconnect`），换用“不复位 USB”的控制台
  初始化后仍消失。下一步用**纯汇编最小镜像**（只写 USB EP1）区分“未执行”与“执行后挂死”。
- 注意：清 `build/s3` 时把原厂 16MB flash 备份 `build/s3/backup/flash-16MB.bin` 删掉了；
  原厂固件已无本地备份（`0x0` 处已被本内核覆盖）。如要恢复原厂，需要重新从官方固件包刷。

- **S3 上板成功（2026-11）**：USB-Serial/JTAG 打印 `c6os s3 boot` / `c6os: alive`。
  三个关键修复：
  1. **`.rodata` 不能放 IRAM `0x403C...`**：该地址是 Xtensa 指令别名，数据 load 触发
     `Guru Meditation Error: LoadStoreError`（`EXCVADDR` 指向字符串）。链接脚本把
     `.rodata*` 并入 `.data`（DRAM `0x3FCE3000`）。
  2. **USB PHY 归属**：S3 内部 FSLS PHY 默认可能给 USB-OTG；应用要先写
     `RTCCNTL.usb_conf`（`0x60008120`）`SW_HW_USB_PHY_SEL(bit20)=1`、
     `SW_USB_PHY_SEL(bit19)=0` 把 PHY 切回 USB-Serial/JTAG，再使能
     `SYSTEM_PERIP_CLK_EN1` bit10 与 `CONF0.USB_PAD_ENABLE(bit14)`。
  3. **看门狗**：`start.S` 里过早写 TIMG0 不可靠；改在 `port_init` 先开
     `SYSTEM_PERIP_CLK_EN0` bit13（TIMG0），再按 `0x50D83AA1` 解锁写
     `WDTCONFIG0/1=0`。否则约 300ms 被 `TG0WDT_SYS_RST` 复位，USB 永远枚举不上。
- 实测启动日志（拨插 USB，非按 RESET）：
  `ESP-ROM ... load:0x3fce3000,len:... load:0x403c9000,len:... entry 0x403c901c`
  → `c6os s3 boot` → `c6os: alive`。`--ram-only-header` 会带一条
  `SHA-256 comparison failed ... Attempting to boot anyway`，不影响启动；后续改成
  带 SHA256 的普通镜像即可消除。
- 注意：本板按 RESET 会让 USB 直接掉线不回来，验证请用**拔插 USB**（重新上电）。

- **S3 协作调度实测（2026-11）**：`tests/t_s3_sched.c6` 两任务 A/B 交替 `yield`，串口输出
  `order: ABab` / `PASS: sched`。`port/s3/ctx.c` + `ctx.S` 用静态 4KB 栈池，call0 保存
  `a0–a15 + sp`；`port_task_switch` 必须先把目标任务写入 `g_s3_cur`，否则每次切换都从
  任务入口重启（表现为 `order[]` 越界 `StoreProhibited`）。
- S3 测试镜像构建：
  `make BUILD=build/s3test S3_MAIN=tests/t_s3_sched.c6 S3_EXTRA_C6="kernel/task.c6 kernel/tick.c6 kernel/timer.c6" s3`

- **c6 C99 后端指针加载修复（2026-11）**：`t != 0` 在 32 位目标上恒真。根因是
  `tcc/c99-gen.c:load()` 对 `VT_LLONG` 一律发出 `*(long long *)slot`，而指针局部槽
  只写 4 字节，高半是脏的；c6 跑在 64 位主机上又按 `PTR_SIZE==8` 把指针比较升成
  64 位。修复：当 `sv->sym` 是 `VT_PTR`/`VT_FUNC` 时改用
  `(long long)(unsigned long)*(void **)slot`（按目标指针宽度加载）。
  superc 仓库提交 `a8d010a`；`make c99test` 103/103 通过；S3 上 `os_timer_tick`
  恢复原来的 `t && active && expire` 写法后不再误入空指针分支。
- **S3 tick 实测通过（2026-11）**：`tests/t_s3_tick.c6` 串口输出
  `DONE elapsed=100` / `PASS: tick`。此前“约 24 个 tick 后停住”其实是三个问题叠加：
  1. **TG0 看门狗每 ~3s 复位一次**（`dmesg` 里 USB 每 3 秒 disconnect/reconnect）。
     `port_init` 的关闭只做一次且不可靠，现改为 `s3_wdt_kick()` 在每次 `port_idle`
     里重新解锁并清零 `WDTCONFIG0/1`，复位消失。
  2. **CPU 仍是复位后的 40MHz XTAL**，不是 240MHz；按 240MHz 算的
     `2,400,000 cycles/tick` 大了 6 倍。现按 40MHz 用 `400,000 cycles/tick`
     （真正的 240MHz PLL 配置留作 M0 后续项）。
  3. **USB-Serial/JTAG 发送**：写入前必须等 `EP1_CONF.WR_DONE` 清零，否则 FIFO
     写不进去、`DATA_FREE` 再也不置位，串口在几十字节处整体卡死；`port_putc`
     已加这段等待。
- **c6 → C 变参 ABI**：`kprintf("elapsed=%u", (u64)...)` 在 S3 上只打出
  `elapsed=` 就停住（c6 调用侧与 C `va_list` 布局不一致）。S3 测试暂时改用手写
  十进制输出；`kprintf` 的变参修复单列为 c6 后续项。
- S3 测试镜像构建：
  `make BUILD=build/s3test S3_MAIN=tests/t_s3_sched.c6 S3_EXTRA_C6="kernel/task.c6 kernel/tick.c6 kernel/timer.c6" s3`


- **x86-64 参考目标上板等价验证（2026-11）**：`make run-x86` 在 qemu 里从自写引导扇区启动，
  经 16→32→long mode 进入 c6 生成的 64 位 `os_main`，串口输出
  `c6os x86_64 boot` / `PASS: x86 hello`。要点：
  1. qemu 8.2 的 `-kernel` 不再接受 multiboot/PVH，只能走**自有引导扇区**
     （int13h LBA 读平铺镜像到 0x10000，再切保护模式）。
  2. 4 级页表需要 PML4→PDPT→PD 三层，直接把 PS=1 的 PD 挂在 PML4 下会 triple fault。
  3. c6 的 IR 在 `-O1` 下会用 `movaps` 清栈槽；必须开 CR4.OSFXSR/OSXMMEXCPT，
     或按内核禁浮点约定用 `-mno-sse -mno-sse2` 重编译 IR。

- **x86-64 参考目标任务/时基（2026-11）**：新增 `port/x86_64/ctx.S` 协作上下文
  （保存 rbx/rbp/r12–r15 + rsp + 返回地址）与 `ctx.c` 静态栈池，`make run-x86-sched`
  输出 `order: ABab` / `PASS: x86 sched`；`make run-x86-tick` 用 `rdtsc` 每 10M 周期
  推进一 tick，`os_task_delay(100)` 实测 `elapsed=100` / `PASS: x86 tick`。
  裸机无中断源，`port_idle` 用 `pause` 忙等而不是 `hlt`（否则永不唤醒）。
  引导扇区一次读 255 扇区（0x10000–0x2FDFF），覆盖 ~100KB 的内核载荷。

- **rv32 参考目标（2026-11）**：`make run-rv32` 用 qemu-riscv32 user-mode，c6 IR 的
  `target triple/datalayout` 由构建规则改写成 riscv32（c6 本身只产出 x86-64 IR），
  串口走 `write(1,...)` 系统调用，输出 `c6os rv32 boot` / `PASS: rv32 hello`。

- **rv32 调度与 tick（2026-11）**：`port/rv32/ctx.S` 保存 ra/s0–s11/sp，
  `make run-rv32-sched` 输出 `order: ABab` / `PASS: rv32 sched`；
  `port_idle` 用 `csrr time` 每 1,000,000 周期推进一 tick，
  `make run-rv32-tick` 输出 `elapsed=100` / `PASS: rv32 tick`。
  32 位目标缺 `__udivdi3/__umoddi3`，已在 `rt/x86_libc.c` 补移位实现。

- **x86-64 抢占（2026-11）**：`port/x86_64/irq.c` 建 IDT、重映射 PIC、PIT 100Hz；
  `irq.S` 保存完整陷阱帧，抢占时把帧当成任务上下文切回调度器，恢复时
  `iretq`。`make run-x86-preempt` 两同优先级任务纯忙等，输出
  `ca≈1.18M cb≈1.19M` / `PASS: x86 preempt`。
  两个关键坑：抢占路径不回 `iret`，必须在切回调度器后 `sti`；切换前把
  `g_in_task` 清零，避免在调度器栈上再次抢占写坏任务上下文。

- **M2-2 有序超时队列（2026-11）**：`os_timeout_add/cancel/pop_expired` 用绝对
  deadline 有序插入（`(i32)(a-b)` 处理 u32 回绕）；`os_sched_tick` 只弹到期项，
  不再线性递减 `delay_left`。阻塞/延时/唤醒/删除都同步取消，减少 M3-5 的双归属窗口。
  host `t_timeout`：100 个乱序插入后 deadline 单调、取消中间项、到期全弹出 PASS。

- **S3 level-1 定时器中断（2026-11，真板 PASS）**：`port/s3/irq.S` 在 IRAM 建 1KB
  向量表（Xtensa `j` 是 3 字节，0x300 偏移要 256 条），`wsr vecbase` 前先清
  `PMS_CORE_0_VECBASE_OVERRIDE`（0x600C11C0 SEL=0，否则 VECBASE 被 ROM 覆盖），
  并清 `PS.UM`（ROM 进来是 user mode，level-1 会走 0x340 用户向量）。
  `CCOMPARE0 = CCOUNT + 400000`、`INTENABLE |= (1<<6)`，handler 保存 a0–a15/EPC1/PS，
  用 `wsr PS + rsync + rfe` 返回。`make ... S3_MAIN=tests/t_s3_irq.c6 s3` 实测
  `PASS: s3 irq tick`（纯忙等任务里 tick 仍推进 5 个）。`port_idle` 改为 `waiti 0`。

- **模拟器异步 tick 抢占（host sim PASS）**：`port/sim/port_ctx.c` 用 `SIGALRM`
  （10ms）模拟定时器中断，handler 里 `os_sched_tick()` 后 `swapcontext` 到调度器；
  两个忙等任务完全不让出 CPU，仍都能推进（`ca≈6.9M cb≈7.3M`），输出
  `PASS: sim preempt`。handler 走 `os_sched_preempt_ctx()` 直接切到目标任务
  （不经过协作调度器），与 S3 计划的中断返回路径同构。关键坑：信号处理栈
  **不能**用 `SA_ONSTACK` 共用 altstack，否则后一次中断会覆盖前一个任务挂起中的
  sigreturn 帧，任务会“凭空返回”。

- **S3 定时器中断抢占（真板 PASS）**：level-1 入口把 a0/a2–a15 + EPC1 + PS 压成
  80 字节陷阱帧，`s3_timer_irq(frame)` 只把 `ctx->sp` 指到该帧，`os_sched_tick()`
  后用 `os_sched_preempt_ctx()` 选出下一个任务，入口改 `a1 = target->sp` 并复用
  “弹帧 + `rfe`” 路径。任务创建时预置同样格式的初始帧（a2=entry、a3=arg、
  EPC=tramp）。两个同优先级忙等任务都不 yield，20 tick 内计数 `ca=61198 cb=61311`。
  关键坑：XTOS 的 `PS` 必须用 `wsr ps` 写入“去掉 EXCM/INTLEVEL 的值再或上 EXCM”
  后 `rfe`；协作切换保持 `ret`（a0=恢复 PC）。

- **M6-3 关中断嵌套（host PASS）**：`u32 port_irq_save()` 返回进入前状态、
  `port_irq_restore(state)` 恢复；5 层嵌套返回 0/1/2/3/4，倒序恢复后再次 save 仍为 0。
  sim 用计数模拟；x86 保存 RFLAGS 并清 IF；S3 用 `rsil a2,15` / `wsr a2,ps`；
  rv32 参考机是用户态，当前 no-op。

- **S3 陷阱入口（真板 PASS）**：`_vec_level1` 先读 `EXCCAUSE`，等于 4 才是定时器
  中断，其余跳到 `_vec_exc`，把陷阱帧交给 `s3_trap()` 打印 `cause/pc/ps` 并停机。
  `tests/t_s3_trap.c6` 执行 `ill`，实测 `*** TRAP cause=00000000 pc=403cb9f0 ps=00060500`；
  定时器用例仍 `PASS: s3 irq tick`。

- **M2-4 tick 抖动（真板 PASS）**：定时器 ISR 入口读 `CCOUNT`，统计相邻中断间隔，
  `os_jitter_min/max/avg/p99/count()` 输出；200 tick 后 `avg=401052` cycles
  （100.26Hz，理论 400000），99% 偏差落在 <2000 cycles 桶。同时修掉调度器空转时
  `g_s3_cur` 仍指向已阻塞任务的问题：S3 `port_leave_task()` 现在清空当前 ctx，
  否则 ISR 会把 idle 上下文写进阻塞任务。

- **M1-2 就绪位图 32 组（host PASS）**：`t_prio32` 先同时挂 31/5/10 三个就绪任务，
  验证 `ctz32(ready_bit)` 选最高优先级得到 5→10→31；再对 0..31 每个优先级单独
  创建/运行一次，全部命中。

- **M5-3 错误码映射（host PASS）**：`t_los_err` 在任务上下文里逐项断言
  `LOS_ERRNO_SEM_INVALID/TIMEOUT`、`LOS_ERRNO_TSK_INVALID/NO_MEMORY`、
  `LOS_ERRNO_QUEUE_INVALID`，输出 `PASS: LOS error mapping`。

- **M4-1 泛型值队列（host + S3 PASS）**：`OsQueue` 改为按 `item_size` 字节拷贝，
  `os_queue_init_ex/put_item/get_item` 支持任意元素；`include/c6os/queue_t.h`
  用 c6 泛型 `Queue@T` 包装成 `q_init/q_put/q_get`。`t_queue_generic` 覆盖
  `int`/`u64`/`struct Pair`，输出 `PASS: generic queue`；S3 `t_s3_ipc` 的
  q-init/put/get 与其余 IPC 全 PASS。

- **M3-5 等待节点竞争（host PASS）**：`t_race` 让 waiter（prio 2）循环
  `os_sem_pend(...,1)`，poster（prio 1）交替 `post + yield`，双方每轮都
  `os_sched_tick()` 推进超时；100000 轮后 `ok+timeout==N`、`bad==0`，
  `os_task_count()==0`，没有双重入队/唤醒泄漏。

- **M6-1 Hwi 注册表（host PASS）**：`os_hwi_create/delete/enable/dispatch/count`
  维护 32 个中断槽；`t_hwi` 注册 IRQ 2/5/9，分别带不同 arg 触发，验证计数、
  禁用后不触发、重复注册失败、删除后计数下降，输出 `PASS: hwi 3 irq`。

- **M6-1 LOS_Hwi 双 API（host PASS）**：新增 `LOS_HwiCreate/Delete/Enable/Disable`，
  映射到 `os_hwi_*`；`t_hwi` 追加 LOS 路径，3 个 IRQ 共存与禁用/删除全部 PASS。

- **M7-1 shell 核心（host PASS）**：`os_shell_exec()` 解析一行命令，内置
  `help/tick/ps/free/log`（`free` 绑定 `OsHeap`，`ps` 遍历任务表打印 id/prio/状态/名字，
  `log` 走 `klog_dump`）。`t_shell` 捕获输出并逐条断言，`PASS: shell`。

- **M7-1 COBS 帧（host PASS）**：`cobs_encode/decode` 带可选 0x00 分隔符；
  `t_cobs` 验证 `{11 22 00 33}` → `03 11 22 02 33 00`、连续 5 个 0 的块码，
  以及编码→解码回环，输出 `PASS: cobs`。`os_shell_exec_frame()` 已把 COBS 帧解成
  一行再执行，`t_shell` 用编码后的 `tick` 帧走通。

- **S3 shell 输入基础（未完成）**：`port_getc()` 已读 `USB_SERIAL_JTAG_EP1_REG`
  并用 `EP1_CONF.SERIAL_OUT_EP_DATA_AVAIL` 门控、`OUT_EP1_ST.REC_DATA_CNT`
  计数批量取字节；默认 S3 构建加入 `rt/shell.c`、`rt/cobs.c`、`kernel/heap.c6`，
  `t_s3_shell` 可构建并输出 banner。调试中曾观察到主机写入后 `EP1_CONF` 由
  `0x2` 变 `0x6`、`OUT_EP1_ST` 计数变为 3，但 shell 任务未稳定取到命令；
  下一步在任务里打印每次 `port_getc()` 的返回与寄存器。

- **M7-1 命令补齐（host PASS）**：新增 `date`（tick→ms uptime）与 `reboot`
  （`port_reboot()`，S3 置 `RTC_CNTL_OPTIONS0.SW_SYS_RST`，host no-op）。
  `t_shell` 断言 `uptime_ms=`，命令表覆盖 help/tick/ps/free/log/date/reboot。

- **S3 构建源列表修复**：`$(BUILD)/c99/.stamp` 原先用 `cmp` 只比较源文件**路径列表**，
  内容改了但路径不变时会跳过 c6 重编译（曾导致改了测试却烧旧镜像）。现在
  `.stamp` 依赖 `s3-src-check` 且每次调用 c6，保证 `S3_MAIN/S3_EXTRA_C6` 变化生效。

- **任务 magic 与 clean 构建（host PASS）**：`OsTask` 增加 `magic`，创建置
  `0xC6A50001`，删除/回收清 0，`os_task_get` 同时校验 state+magic；`t_task2`
  删除后 `os_task_get(id)==0`。另修 `check-host` 漏列 7 个测试依赖的问题，
  `make clean` 后 34 项全 PASS；新增 `make check-all = check-host + x86 + rv32`。

- **M8-5 上板文档**：新增 `docs/board-s3.md`，记录本板实测的下载模式、`--before usb-reset`
  / `--after hard-reset`、115200 raw 串口、VECBASE/PMS/PS.UM、TIMG0 看门狗、陷阱分流，
  以及“原厂备份丢失、回滚需整片官方固件”的风险。

- **M5-4 原生/LOS 一致性（host PASS）**：`t_consistency` 同一段断言分别走
  `os_sem_*`/`os_queue_*` 与 `LOS_Sem*`/`LOS_Queue*`，比较返回码、超时失败、
  指针出队和 4 字节值（0x1234 小端 34 12）一致。

- **M7-3 帧缓冲基础（host PASS）**：`OsGfx` 保存 RGB565 缓冲与宽高，
  `os_gfx_pixel/get/fill_rect/blit` 全部做边界裁剪；`t_gfx` 验证整屏填充、
  负坐标裁剪、3×3 blit 和越界像素不写，输出 `PASS: gfx`。

- **M7-2 面板 profile（host PASS）**：`os_panel_pick(rddid)` 匹配
  `0x8552→st7789 240×280`、`0x7791→st77916 360×360`，未知 ID 回退 ST7789；
  `t_panel` 验证三种输入，输出 `PASS: panel probe`。

- **M7-3 数字字体（host PASS）**：`os_gfx_char/text` 用 8×8 点阵绘制
  `0-9` 与 `:`，支持整数倍缩放；`t_gfx` 绘制 "1" 并断言字形像素与空白行。

- **M7-4 仪表盘渲染（host PASS）**：`os_dash_render(g,tick,tasks,heap_used)` 清屏后
  用 2× 数字分三行画白/绿/红数值；`t_dash` 统计非背景像素 >50，输出 `PASS: dash`。

- **M7-3 字库扩展**：8×8 点阵增加 `A-Z`、空格、`-`、`.`，`os_gfx_text` 可绘制
  `"CPU-1"` 一类标签；`t_gfx` 用 `"A1"` 覆盖字母与数字。

- **M8-1 S3 长稳（真板 PASS）**：`t_s3_stress` 每轮创建 prio2 worker、
  `os_task_delay(1)` 让其运行退出，再检查/回收；每 5000 轮打印 `step/runs`。
  25000 轮从 00:20:11 跑到 00:29:59（约 9m48s），最后 `step 25000 runs=25000`
  紧接 `PASS: s3 stress`，任务数回到 1（driver 自身），全程无 panic。
  串口抓取注意：杀掉后台 capture 时必须连子进程一起杀，否则残留 python
  会占住 `/dev/ttyACM0` 导致后续 esptool 报 I/O error。

- **M7-1 S3 shell 输入打通（真板 PASS）**：USB-Serial/JTAG OUT 必须用 **32 位读**
  `*(volatile u32*)0x60038000 & 0xFF`，用 8 位读会一直得到 0；数据可用性看
  `INT_ST bit2`，字节数取 `OUT_EP1_ST[22:16]`，读完清 `INT_CLR bit2`。
  实测发 `ps\r/free\r/help\r` 得到 `ps n=1`、`1 1 X sh`、`used=0 ...`、
  `help tick ps free log date reboot`。
- **跨语言结构体 ABI**：c6 C99 后端与 gcc 的 `OsTask` 布局不一致，shell 不能直接
  解引用；新增 `os_task_info(idx,id,prio,state,name,cap)` 与 `os_sys_heap_*`
  让 C 侧只走 c6 导出函数。`rt/shell.c` 已改用这两个接口。
- **S3 构建规则修复**：C99 缓存按“源文件路径列表”判断导致改头文件不重编；改为
  `S3_C6` 每个源文件一条规则、依赖全部 `include/c6os|los/*.h`，彻底避免旧布局。

- **c6 C99 与 C 的结构体布局差异**：c6 `-c99` 后端按 64 位主机布局生成结构体偏移
  （`OsTask` 步长 88），而 xtensa-gcc 按 32 位是 72。因此 **C 文件不得直接解引用
  c6 内核结构体**：`rt/shell.c` 的 ps/free 已改为 `os_task_info()` /
  `os_sys_heap_*()` 只读接口，S3 实测 `ps n=1 / 1 1 X sh`、heap 数值正确。
- **S3 构建规则**：`$(BUILD)/c99/%.c` 旧缓存只比较源路径列表，改头文件不重编；
  已改为 `S3_C6` 每个源文件一条 c6 规则，依赖全部 `include/c6os|los/*.h`。

- **M6-2 ISR→任务延迟（真板 PASS）**：`s3_irq_set_hook()` 在定时器 ISR
  `os_sched_tick()` 之后 post 信号量；worker 每 tick `os_sem_pend` 醒来读
  `CCOUNT - ISR入口CCOUNT`。100 次：min 2943 / avg 2992（74.8µs）/
  max 4486 cycles（112µs），平均满足 <100µs。hook 为空时对原中断路径零影响。

- **S3 面板 ID 探测（未通过）**：`t_s3_panelid` 在微雪 1.85 引脚上 bit-bang
  QSPI：CS 拉低→0x0B+00 04 00→8 dummy→单线读 3 字节，返回全 0；
  已尝试 TCA9554 0x20 配置 EXIO2 输出并 0/1 复位，仍为 0。下一步用示波器/
  确认板型（微雪 ST77916 QSPI vs 面包板 ST7789 SPI）与复位极性。

- **面板硬件识别受阻（真板）**：两条候选路径都试过：
  1) 微雪 ST77916 QSPI（PCLK40/CS21/D0 46/D1 45/D2 42/D3 41）：
     0x0B+00 04 00+8 dummy，**从 D1/IO1 单线读**，复位 TCA9554(0x20)
     会卡住（暂禁用），读回 `00 00 00`。
  2) 面包板 ST7789 SPI（SCLK21/SDA47/DC40/CS41/RST45）：
     0x04 后读 4 字节，全 0（可能模块未接 SDO）。
  3) 背光测试：GPIO42 高 2s、GPIO5 高 2s，屏幕均不亮。
  4) GPIO 回环：pin46/45 输出高可读回 1，pin42/41/40/21/10/11 读回 0；
     IO_MUX sel=0..7 对 pin42 均无回环（这些脚被屏/触摸/其他外设占用或非 GPIO）。
  结论：当前只能确认“ID 读路径/背光/复位都不在已试引脚上”，需要屏幕 FPC
  丝印或板子型号照片；在此之前 M7-2/3/4 的真实点亮无法继续。

- **S3 GPIO 回环诊断**：`s3_gpio_loop` 写高/低后读 `GPIO_IN/IN1`；46/45 正常，
  42/41/40/21/10/11 始终为 0；`s3_gpio_loop_sel` 对 pin42 扫 IO_MUX 0..7 也无变化，
  说明这些脚不是空闲 GPIO（接屏/触摸）或需要外设功能，不能当普通 IO 探测。

- **官方固件对照（真板）**：下载 xiaozhi-esp32 v2.5.2 的 1.85 / 1.85b / 1.85c
  合并镜像并烧到 0x0：
  - `1.85`：启动即报 `tca9554 write_direction_reg failed` 并 abort；
  - `1.85c`：同样 TCA9554 失败；
  - `1.85b`：`77916_spi: LCD panel create success`、`Backlight: Set brightness to 75`，
    随后 ES8311 I2C(0x30) 失败 abort；但**屏幕始终不亮**。
  1.85b 源码确认了真实引脚：PCLK40/CS21/D0 46/D1 45/D2 42/D3 41、**RST=GPIO3**、
  BL=5、ST77916 360×360 QSPI，并已生成 `include/c6os/st77916_table.h`
  （v1/v2 两套初始化命令）。结论：屏/背光在当前硬件上 1.85b 官方固件也不亮，
  更像屏排线/背光供电或板型不符，已先恢复 c6 `t_s3_irq` 镜像。

- **M8-2 core1 启动尝试（未通过）**：core1 入口在 IRAM 置自己的 SP/VECBASE 后循环加
  `g_core1_count`；core0 写 0x600C0014（bit1 CLKGATE、bit2 RESET、bit0 RUNSTALL，
  MESSAGE 暂按 bit16 起放入口地址）后等待，读回 count=0。说明启动地址字段编码
  不对（地址 0x403Cxxxx 被截断）或需要 ROM `ets_set_appcpu_boot_addr`；暂不继续。

- **M8-2 core1 启动（真板 PASS）**：正确寄存器是 `SYSTEM_CORE_1_CONTROL_0`
  0x600C0000（bit1 CLKGATE、bit2 RESET、bit0 RUNSTALL）与 `CONTROL_1`
  0x600C0004（32 位入口地址，之前误用 0x600C0014 导致 count=0）。core1 入口在
  IRAM 设自己的 SP/VECBASE 后计数；core0 等 2M 循环读回 `count=83`，输出
  `PASS: core1`。SMP 调度仍未接。

- **ST77916 QSPI 软件驱动（待上电验证）**：`port/s3/panel.c` 增加 4-line bit-bang
  命令（0x02/cmd/0x00 + 参数）、0x32 颜色写、GPIO3 硬复位、GPIO5 背光，使用
  `include/c6os/st77916_table.h` 的 v1 初始化表；`t_s3_lcd` 循环红/绿/蓝/白。
  烧写运行后 **USB 直接掉线**（`/dev/ttyACM0` 消失），符合“无电池时屏/背光
  电流把 USB 拉垮”的猜测；接 3.7V 电池后再验证。

- **M8-2 双核并行用例（待上电）**：`tests/t_s3_twocore.c6` 启动 core1 计数循环，
  core0 同时跑 20 万次内核任务循环，完成后打印 `core0=/core1=` 并要求两者非 0；
  镜像 `build/s3tc/c6os.bin` 已构建，等 USB/电池恢复后上板。

- **M7-4 任务表/日志行**：`os_dash_task_row(g,y,id,prio,state,name)` 画
  id/prio/状态/名字，`os_dash_log` 画灰色日志行；`t_dash` 追加两行渲染断言。

- **M8-2 core1 邮箱（待上电）**：core1 循环里比较 `g_core1_cmd/ack`，core0
  `s3_core1_send()` 自旋等应答；`t_s3_twocore` 发 100 条命令，同时 core0
  20 万次任务循环，要求 `ack==100` 且两核计数非 0。

- **M7-2 ST77916 表校验（host PASS）**：`t_st77916` 遍历 v1/v2 初始化命令，检查
  参数长度 ≤16、延时 ≤2000、命令数 >50，输出 `PASS: st77916 table`。

- **M7-3 帧缓冲→QSPI**：`s3_lcd_blit(fb,w,h)` 设窗口后用 `0x32` 逐像素发
  RGB565；`t_s3_lcd` 先填色再 blit 8×8 红块，等电池/上电后看屏验证。

- **S3 IRQ 嵌套用例（待上电）**：`t_s3_irqnest` 任务里 `port_irq_save()` 后忙等
  5000 万次（>1s），要求 tick 冻结；`port_irq_restore()` 后 `os_task_delay(2)`
  要求 tick 恢复前进。镜像 build/s3in 已构建。

- **M3-4 读后清（host PASS）**：`LOS_EventRead` 支持 `LOS_WAITMODE_CLR`，
  读到 bits 后 `os_event_clear(e,bits)`；`t_los_event_clr` 写 0x5，读 0x1 后
  再读 0x1 超时、读 0x4 成功，输出 `PASS: event clear`。

- **M7-3 8×16 字符单元**：`os_gfx_char16/text16` 将 8×8 点阵每行画两遍，
  得到 8×16 单元（当前字库仍是 8×8 形状）；`t_gfx` 断言 "AB" 的 (3,0)/(3,1) 同时点亮。

- **risc6 裸机定时器（模拟器 PASS）**：新增 `port/rv32bare/`（`.risc6_bare` 标记、
  `mtvec`/`mret` 陷阱、32 寄存器帧、MMIO 0x40000000 控制台）与
  `tests/t_rv32bare_tick.c6`；`make run-rv32bare-tick` 在 `~/risc6/build/risc6 --bare`
  下输出 `PASS: rv32 bare tick`，`insns=263076 rc=0`。这是在**指令边界注入 MTIP**
  的真陷阱路径，不是协作 tick。
- **risc6 用户态回归**：现有 `rv32 hello/sched/tick` 全部在 risc6 上跑通：
  hello 1776 条 / sched 36318 条 / tick 1,876,629 条指令，输出与 qemu-riscv32 一致。

- **risc6 回归入口**：新增 `make check-sim`，依次跑 rv32 user 的 hello/sched
  和 bare MTIP tick；当前输出 hello `insns=1776`、sched `36318`、bare tick
  `263076`，均 rc=0。risc6 已支持 1–4 hart（见 risc6 仓库 E7），M8-2 的每核静态分区已在 `t_rv32bare_smp` 上跑通；真板双核仍待上电。

- **S3 面板改用 GPSPI2 硬件 SPI（真板跑通初始化+整屏刷新）**：
  `port/s3/panel.c` 从 bit-bang 改为 SPI2 CPU 直写 FIFO（W0..W15，64 字节/次），
  `t_s3_lcd` 输出 `fill_cycles=5159894`、`blit_cycles=5808687`、`PASS: s3 lcd`。
  用 SPI 分频档位（/4、/24、/40、EQU_SYSCLK）实测传输耗时线性变化，反算
  **CPU 跑在 80MHz PLL**（不是 40MHz XTAL），故整屏 blit 约 73ms ≈ **14fps**，
  过 M7-3 的 ≥10fps 线。详细配方与自检手段见 `docs/s3-panel-bringup.md`。

- **`SPI_CLK_GATE` 必须置 `CLK_EN`(bit0)**：IDF `spi_ll_master_init` 里是
  `clk_en/mst_clk_active/mst_clk_sel` 三位一起置；只置后两位时模块时钟被门控，
  写 `CMD.USR` 读回仍是 0、SCLK 不出波形、面板一个字节都收不到，但寄存器轮询
  "立刻通过"，极易误判成事务正常。同时把 SPI 对齐原厂：mode 3
  （`MISC.CK_IDLE_EDGE` + `USER.CK_OUT_EDGE`）、`MISC.CS_KEEP_ACTIVE`。

- **`volatile` 忙等会把 CPU 卡死（`memw` 屏障）**：GCC 给每个 volatile 访存插
  `memw`，SPI 事务后只要有 APB 事务未回，下一条 `memw` 就永久等待——表现为
  串口突然静默、定时器中断也不再进，看着像"整机死机/复位"。面板驱动内的延时
  因此改成不带 volatile 的 `nop` 循环。

- **RTC 超级看门狗 SWD 未关 → 每 ~3.5s 整片复位**：读
  `RTC_CNTL_RESET_STATE_REG`（0x60008038）低 6 位得 `0x12`(SYS_SUPER_WDT)，
  表现是「串口只出几行 + USB 每隔几秒重新枚举」，此前多轮排查都被它误导。
  `port/s3/console.c port_init()` 里按 `0x600080B8=0x8F1D312A` →
  `0x600080B4 |= 1<<30`(SWD_DISABLE) → `0x600080B8=0` 关闭后恢复正常。

- **已修复：`t_s3_irq` 的 tick 推进失败**（原记录为"未解问题"）。根因是
  `port_core_id()` 读 Xtensa `rsr.prid` 在这颗 S3 上拿到的是垃圾值（core0=0xCDCD、
  core1=0xABAB），恒等于 1 → `os_sched_tick()` 里"非 0 号核直接返回"的 SMP 保护
  永远命中 → tick 不前进（ISR 其实在跑）。改成启动时按核登记 PRID 值、查表返回
  下标后，真板实测：`t_s3_irq` → **`PASS: s3 irq tick`**；`t_s3_dash` 的
  `tick=57/83/109…` 稳定递增；`t_s3_shell` 正常出 `shell ready` / `shell>`。

- **S3 面板"只有背光"的根因：GPIO 矩阵输出没打开输出使能**（本轮找到并修掉）：
  只写 `GPIO_FUNCx_OUT_SEL_CFG.func_sel`=101/103/110 而不置 `GPIO_ENABLE_REG`
  对应位时，SCLK/MOSI/CS 三根脚是高阻+内部上拉（回读恒 1），面板收不到任何
  字节；而 SPI 事务照常完成（`CMD.USR` 自清、耗时随分频线性变化、移位数据在动），
  所以此前所有"SPI 正常"的判断都成立却点不亮屏。修好后回读立刻正常：CS=0、
  MOSI 采样 996/2000、CS 采样 0/2000。诊断手法（读 pad 电平 / 传输中采样 /
  扫 0..127 号输出信号）见 `docs/s3-panel-bringup.md` §4；顺带修了
  `SPI_CLOCK` 的 H+L≠N 占空比错误（改回自洽的 0x3041）。

- **`port_core_id()` 一直是错的（PRID 在这颗 S3 上是垃圾值），修好后 tick 才动**：
  Xtensa `rsr.prid` 在本板读回 core0=`0xCDCD`、core1=`0xABAB`（三种写法一致、
  每核稳定但都不是 0/1），于是 `port_core_id()` 恒返回 1 → `os_sched_tick()` 里
  "非 0 号核直接返回" 的 SMP 保护一直命中 → **tick 永远不前进**（面板/仪表盘上
  `tick=0` 的真凶，不是定时器问题：ISR 实测在跑）。
  修法：`port_core_bind_self()` 让每个核在入口把自己的 PRID 值登记进
  `g_prid_base[]` 槽位（core0 在 `port_init`、core1 在 `core1_entry`），
  `port_core_id()` 按值查表返回下标。修后 `t_s3_dash` 的 tick 正常递增，
  `t_s3_core1` 也正确报 `core_id=0`/`prid=1`。
  教训：RTC 慢速内存 mark（0x50000000）在这块板子上不可靠（2/3/7 号字读到过
  垃圾值），诊断要用串口打印，别只信 mark。

- **M8-2 双核内核调度真板 PASS（本轮）**：三处修复后 `t_s3_smp` / `t_s3_smp_sem` 均通过。
  ①`ctx.S` 的核槽位写死成 `g_sched[0]` → 改成读 PRID 与 `g_prid_base[0]` 比较取下标；
  ②`port_task_switch` 里"保存现场"和"算核号"的顺序：**必须先压帧**，算核号要用 a3/a5/a6/a12，
  先动它们会毁掉被打断任务的寄存器（表现为随机 `TRAP cause=1c`/LoadStoreAlignment）；
  ③切换路径**不能** `callx0` 进 C 函数（windowed 风格调用约定不转窗口，a12-a15 被冲掉，
  第一次改就因此让目标 ctx 变脏指针）。这三条已写进 `port/s3/ctx.S` 的注释。

- **S3 面板初始化延时不够（按手册重算）**：`dly()` 实测 5 cycles/单位
  （`dly(1200000)` 只有 6.0M cycles ≈ 75ms），而 ST7789 要求复位释放/SWRESET/
  SLPOUT 之后各 ≥120ms，原来三条都只等 75ms——命令发太早面板会直接不理。
  改成 `DLY_120MS`=3000000（≈187ms）、`DLY_20MS`=1000000（≈31ms）。

- **板上当前状态（收工快照）**：`tests/t_s3_lcd_kiosk.c6` 正在板上循环：
  纯色红→绿→蓝（各 1.2s）→ 8 色竖条 + `C6OS / ST7789 240X240 / BITBANG OK`
  文字（1.2s）→ 仪表盘一帧（1.6s，含 tick/tasks/DASH 字样）。串口同步打印
  `1 red 5168k-cyc … 5 dash 5814k-cyc tick=<n>`，tick 单调递增。
  若屏幕仍全黑，问题已不在 c6os 这一侧的可观测项，而在这三者之一：
  ①面板/排线本身；②这块屏的 SDA 只做输入（回读全不出值，见 §4.4）；
  ③屏需要本驱动之外的初始化（当前已按 ST7789 手册与各家开板示例补齐延时 +
  porch/gate/VCOM/gamma 表）。

- **音量键（VOL+/VOL-）结论：硬件常闭/未装，不是软件问题**。证据链：
  ①上游 `78/xiaozhi-esp32`（v2.5.0 与 main 一致）`xingzhi-cube-1.54tft-wifi`
  定义 `VOLUME_UP=GPIO40 / VOLUME_DOWN=GPIO39`，且 `Button(gpio, active_high=false)`
  → `iot_button` 的 `gpio_config.active_level=0, disable_pull=false`，即**内部上拉、
  按下接地**；②我们按同样配置（IO_MUX 用 39/40 的真实地址 0x600090A0/0xA4，
  MCU_SEL=1 + FUN_IE + FUN_WPU）实测**恒为 0**，按上游语义等于"一直按住"；
  ③原厂固件开机日志 `Set output volume to 80/90/100`（8.1s/9.3s/11.0s）正是
  "VOL+ 恒按下、应用不断加音量"的表现；④全车 GPIO 0..48 变化扫描，按物理键
  无任何电平变化（BOOT=GPIO0 正常）。
  另外修掉一个真 bug：GPIO≥32 的电平在 `GPIO_IN1`(0x60004040)，之前用
  `GPIO_IN >> pin` 是移位越界（未定义行为），读出来是垃圾。

- **S3 GPIO 分组坑（重要）**：`GPIO_OUT/ENABLE/IN` 只到 GPIO31；**GPIO32..53 在
  `GPIO_OUT1`/`GPIO_ENABLE1`/`GPIO_IN1`**。之前读 GPIO39/40 用 `GPIO_IN >> pin`
  是移位越界（未定义行为），恒得 0 —— 音量键"读不到"的一部分原因就在这里。
  已用 `tests/t_s3_in1.c6` 验证：把 GPIO40 当输出驱动高/低，`GPIO_IN1` 能正确
  跟随（`PASS: GPIO_IN1 readable`）。
  另外对照 IDF 源码（`espressif__button/button_gpio.c` 的 `gpio_config` +
  `gpio_ll_pullup_en/input_enable`）确认：按键就是"输入 + 内部上拉 + 低有效"，
  写的是 MTCK/MTDO 那两个 IO_MUX，与我们的写法一致；仍待查的是为什么同样的
  配置在我们固件里读到恒 0（怀疑与 JTAG TAP 对 MTDO 的驱动/释放时机有关）。

- **喇叭/mic 的关键结论（照 IDF v6 源码核对）**：ESP32-S3 的 I2S **没有 CPU 可写的
  TX FIFO，也没有自己的 DMA 描述符寄存器**（`soc/esp32s3/register/soc/i2s_reg.h`
  里只有 CONF/CLKM/RXEOF_NUM 等，没有 OUT_LINK/AHB 寄存器）。它的数据搬运走
  **GDMA 引擎**（通用 DMA，需要在 GDMA 侧配通道 + 描述符链，再用
  `DMA_PERI_OUT_SEL` 把通道接到 I2S0 TX）。所以在 c6os 里要真正出声/收声，
  下一步是实现 GDMA 通道 + 描述符链，而不是继续折腾 I2S 本身。
  参考现成环境：IDF v6.0.1 源码 `/media/winger/inst_26/esp/esp-idf`、工具链
  `/media/winger/inst_26/esp/tools`、上游固件 `/media/winger/inst_26/esp/xiaozhi`
  （已验证：按 `CONFIG_BOARD_TYPE_XINGZHI_CUBE_1_54TFT_WIFI=y` 编译出的固件，
  真板屏亮 + 三个按键都正常）。

- **I2S 发声/收音的实现要点（已从 IDF v6.0.1 源码抄到，供下一步复用）**：
  ESP32-S3 的 I2S 数据搬运走 **GDMA**：
  ① 开时钟：`SYSTEM_PERIP_CLK_EN1.dma_clk_en`（`gdma_ll_enable_bus_clock`）；
  ② 每通道寄存器组 `dev->channel[ch]`（`gdma_struct.h`）：
     `out.link.addr` = 描述符地址、`out.link.start` = 1 启动、
     `out.peri_sel.sel` = 外设触发号（I2S 用 `GDMA_MAKE_TRIGGER(GDMA_TRIG_PERIPH_I2S, 2)`，
     见 IDF `i2s_common.c:802`）；RX 方向对应 `in.link.addr` / `in.link.start` / `in.peri_sel`；
  ③ 描述符沿用 `lldesc_t`：w0 = size[11:0]/length[23:12]/offset[28:24]/sosf/eof/owner，
     w1 = buf 指针，w2 = next 描述符指针；TX 需要 owner=1、eof=1；
  ④ I2S 侧只负责时钟与格式（`TX_CLKM_CONF` 的 CLK_EN(bit29)+TX_CLK_ACTIVE(bit26)+
     时钟源；`TX_CONF1` 的 bits_mod/bck_div；`TX_CONF` 的 tx_start/left_align/msb_first），
     以及 `RXEOF_NUM`。
  ⑤ 麦克风侧是 I2S1（`DR_REG_I2S1_BASE`=0x6002D000，引脚 SCK=5/WS=4/DIN=6），
     与喇叭（I2S0，BCLK=15/WS=16/DOUT=7）分开。
  做到这里就能实现"按 BOOT 录一段、再按回放"。

- **喇叭 GDMA 卡点（下一步继续这里）**：I2S 侧完全正常（BCLK 49229 边沿/0.12s、
  WS/SD 映射都对），GDMA 侧已照 IDF v6 抄到：时钟 `SYS_PERIP_CLK_EN1` bit6、
  通道步长 0xC0、`OUT_LINK`(+0x80, addr[19:0]+start bit22)、`OUT_PERI_SEL`
  (+0xA8, sel=3 对应 SOC_GDMA_TRIG_PERIPH_I2S0)、`OUT_CONF0`(+0x60) 的
  rst(0)/auto_wrback(2)/outdscr_burst(4)/out_data_burst(5)、lldesc 位序
  （与 `esp_rom_lldesc.h` 一字不差）。描述符地址 0x3FCA9BC4、缓冲 0x3FCA0D90
  都在 DRAM。但 `OUT_INT_RAW` 的 bit2 = **OUT_DSCR_ERR** 一直亮，DMA 不喂数据
  （听感只有一声"噗"）。
  下一步建议：把 IDF `gdma_hal.c` 里 TX 通道的完整初始化抄全（burst size、
  priority、channel reset 时序、`out_link` 的 addr 字段基准/宽度），或者干脆
  用 IDF 的 gdma 源码在自己的内核里编一份。

- **S3 抢占与长时间 bit-bang 的冲突（待查，重要）**：`tests/t_s3_preempt_blit.c6`
  里高优先级计数任务 + 低优先级整屏 blit 任务，实测在 blit 过程中发生任务切换
  会陷入 `*** TRAP cause=00000000 pc=00000000`。也就是说内核虽然 100Hz tick
  抢占正常（`t_s3_preempt` PASS），但**在 bit-bang 长循环中间被抢占后恢复不了**
  ——这解释了"重绘期间按键不灵/卡顿"。下一步：核对 `port/s3/ctx.S` 里
  `port_task_switch` 保存/恢复的 EPC 与 frame，以及 `s3_timer_irq` 里
  `port_irq_fill`(frame) 对被打断帧的处理（bit-bang 循环在任务态，帧应在任务栈上）。

- **再更正（最终结论）：抢占在 blit 期间是正常的**。给 `hi_task` 加上入口打印后，
  同一测试实测 `hi_delta=494153`（blit 期间另一个任务跑了 49 万次），
  `tick_delta=72 / sw_try=73 / sw_done=73`。之前的 `hi_delta=0` 是那段
  `for(;;) g_hi++;` 紧循环被优化/测量方式导致的假象，**不是内核 bug**。
  也就是说 GUI 完全可以跑在独立任务里、靠 tick 抢占保持按键响应；
  之前"按键不灵"的真实原因是测试里**每 10ms 把所有行标脏**导致 GUI 不停重绘
  （已改成只在状态变化时标脏，`tests/t_s3_btn_ui2.c6` 真板验证响应正常）。

- **（历史记录，已被上面取代）blit 期间"任务不被调度"的现象**（实测数据：
  `blit cycles=29080k tick_delta=72 hi_delta=0`）——
  tick 正常（364ms 内 72 个 ≈198Hz ✓ 与 rearm 的 400000 cycles@80MHz 一致），
  **但同优先级的另一个任务一次都没被调度到（hi_delta=0）**，
  所以"GUI 卡/丢按键"不是中断风暴，而是**抢占切换在长时间 bit-bang 循环里没生效**。
  下一步：查 `os_sched_preempt_ctx()` 在同优先级下的轮转（`make_ready(g_cur)` 后
  `sched_pick` 是否真的换到另一个任务），以及 `g_sched_lock[core]` 是否被意外置位。
  临时可用方案：GUI 分块 blit + `os_task_yield()`（tests/t_s3_btn_ui2.c6 已验证可用）。

## 本轮收尾状态（S3 真板）

**已完成并真板验证**
1. **面板 ST7789 240×240 点亮**：显示我们自己的画面（纯色/8 色竖条/8×16 文字/
   仪表盘/实时 FPS 表）。通路是 GPIO bit-bang（本板硬件 SPI 的 SCLK 打不出边沿，
   已用 PCNT 与目视双重确认），整屏 ≈29.1M cycles ≈5.7fps。
   关键修复：`cmd()` 与像素数据必须走**同一条** bit-bang 通路（分派放在 `spi_xfer`）。
2. **三个按键全部可用**（BOOT/VOL+/VOL-）：两个真 bug —— ①GPIO≥32 的电平在
   `GPIO_IN1`；②39/40 的 IO_MUX `MCU_SEL` 必须保持 0（设成 GPIO 功能就读不到）。
   屏上按键面板支持局部刷新，GUI 也能跑在独立任务里（tick 抢占正常，
   实测 blit 期间另一任务跑了 49 万次）。
3. **按要求用上游源码现场编译验证**：IDF v6.0.1 + xiaozhi v2.5.0，
   `CONFIG_BOARD_TYPE_XINGZHI_CUBE_1_54TFT_WIFI=y`（默认板型是 BREAD_COMPACT_WIFI，
   编出来会黑屏）；编出的固件烧板后屏亮、三个键正常（用户确认）。
4. 平台侧修复：RTC 超级看门狗每 3.5s 复位、`volatile` 忙等 memw 卡死、
   `port_core_id()`（PRID 是脏值）导致 tick 不前进、`ctx.S` 双核共用保存区
   → 双核 SMP 三个用例 PASS。

**未完成**
- **喇叭**：I2S 时钟/引脚/格式全部正常（BCLK 实测有边沿），GDMA 通道、触发号(3)、
  `OUT_LINK/OUT_PERI_SEL/OUT_CONF0`、`lldesc` 环链都按 IDF 抄了，但
  `OUT_INT_RAW` 的 `OUT_DSCR_ERR` 一直亮、DMA 不喂数据（只出一声"噗"）。
  下一步建议：直接搬 IDF 的 `gdma_hal_ahb_v1.c` + `gdma_ll.h` 进内核调用，
  或核对 `out.link.addr` 20 位字段的地址基准（怀疑 DMA 侧 DRAM 基址不是 0x3FC00000）。
- **mic**：同上（I2S1，SCK=5/WS=4/DIN=6）。
- **WiFi + lwIP**：环境已就绪（IDF v6.0.1 源码 `/media/winger/inst_26/esp/esp-idf`、
  工具链 `/media/winger/inst_26/esp/tools`、上游固件 `/media/winger/inst_26/esp/xiaozhi`），
  下一步：把 esp_wifi 闭源库 + lwIP 源码 + FreeRTOS 垫片接进 c6os。
- 内核：单核任务间 `os_sem_pend(timeout=0)` / `os_sem_post` 的唤醒路径待查
  （跨核 sem 用例是 PASS 的）。

### 屏"连续刷新几秒后定格"的证据链（本轮排查结论）
1. 只创建 GUI 一个任务也会停 → **不是 OS/调度/上下文切换**
2. 串口证明任务一直在跑、每次上屏都执行（240×40 一次 ≈ 2662k cycles ≈ 33ms）
3. `tests/t_s3_struct.c6` → `PASS: struct fields ok`，c6 结构体字段访问正常，
   OsGfx 的 fb/w 每次打印稳定 → 不是内存被踩
4. 关中断 / 不关中断、整块 / 8 行分块、加 CS 脉冲、降速到 2~3MHz
   → 都还是会停
5. PCNT 实测：SCLK 与 SDA 的累计边沿一直在增长（SDA ≈ 660/s，
   与 240×8 分块 + 2Hz 心跳吻合）→ **软件侧从画到发都正常**
6. 停止时刻与"连续更新的时长"相关（约 2~4 秒）；稀疏更新（按键触发）能撑很久
   → 越像面板侧（供电/控制器）而不是驱动逻辑。已把 GUI 改成**只在变化时刷**。

**下一步（硬件侧）**：①连续刷屏时量 3.3V 是否跌落；②用原厂固件长跑动画做对照；
③必要时给面板加软启动/降低刷新率兜底。

### GUI 连续刷新的下一步（硬件 SPI，已备好关键数据）
- 现象定位：原厂固件（硬件 SPI + DMA）长时间动画完全正常 → 面板与供电没问题；
  我们的 bit-bang 连续刷新 2~4 秒后面板就不再接受像素数据（发 DISPOFF 仍会黑屏，
  说明面板活着、命令收得到）→ 必须换硬件 SPI。
- 早先"硬件 SPI 打不出 SCLK"的真因线索：扫 0..255 信号号时**只有 103 会翻转**
  = `FSPID_OUT_IDX`(103) 是通的，而 `FSPICLK_OUT_IDX`(101) 没动 →
  **数据线在出、时钟没出**，问题在 SPI2 时钟配置而不是 GPIO 矩阵。
- IDF v6.0.1 里需要照抄的几处（`esp_hal_gpspi/esp32s3/include/hal/spi_ll.h`）：
  - 时钟：`spi_ll_master_cal_clock()`（`clkdiv_pre`/`clkcnt_n`/`h`/`l` 都写"值-1"，
    `hz > 3*fapb/4` 时才置 `clk_equ_sysclk`；例如 80MHz APB 要 10MHz → n=h=l=8/4/4，pre=1）
  - 启动：`SPI_CMD(0x00)` 置 `USR`(bit24)（改配置先置 `UPDATE`(bit23)）
  - 使能：`SPI_USER(0x1C)` 置 `USR_MOSI`(bit27)、`CK_OUT_EDGE`(bit9)、
    `CS_SETUP`(bit7)、`CS_HOLD`(bit6)
  - 长度：`SPI_MOSI_DLEN(0x28)`；数据：`SPI_W0..`（`hw->data_buf[]`，0x80 起）
  - 模块时钟：`SPI_CLK_GATE(0xE8)` = 7（CLK_EN|MST_CLK_ACTIVE|MST_CLK_SEL）
- 参考实现：`components/esp_hal_gpspi/esp32s3/include/hal/spi_ll.h` 全是 static inline，
  可以直接搬进 `port/s3/panel.c` 的 `spi_xfer()` 里替换 bit-bang。

### 【重要】硬件 SPI 打不出时钟的真因：我用错了寄存器偏移
S3 的 GPSPI2（`components/soc/esp32s3/register/soc/spi_reg.h`）正确偏移：
| 寄存器 | 偏移 | 关键位 |
|---|---|---|
| `SPI_CMD` | 0x00 | `USR` bit24（启动一次传输）、`UPDATE` bit23 |
| `SPI_CTRL` | 0x08 | `WR_BIT_ORDER` |
| `SPI_CLOCK` | **0x0C** | `CLKCNT_N`[17:12]、`CLKCNT_H`[11:6]、`CLKCNT_L`[5:0]、
`CLKDIV_PRE`[21:18]（都写"值-1"）、`CLK_EQU_SYSCLK` bit31 |
| `SPI_USER` | **0x10** | `USR_MOSI` bit27、`CK_OUT_EDGE` bit9、`CS_SETUP` bit7、`CS_HOLD` bit6 |
| `SPI_MS_DLEN` | 0x1C | `usr_mosi_dlen` |
| `SPI_W0..` | 0x98 | 发送 FIFO（`hw->data_buf[]`） |
| `SPI_CLK_GATE` | 0xE8 | 写 7（CLK_EN|MST_CLK_ACTIVE|MST_CLK_SEL） |

之前把 CLOCK 当成 0x18（其实是 USER2）、USER 当成 0x1C（其实是 MS_DLEN），
所以"寄存器能写、时钟不出来"。GPIO 矩阵侧本来就是对的：
`FSPICLK_OUT_IDX=101`、`FSPID_OUT_IDX=103`、`FSPICS0_OUT_IDX=110`
（当年扫信号号时"只有 103 会翻转"正好对应 MOSI 通了、CLK 没通）。
下一步：按上表把 `spi_xfer()` 换成硬件 SPI，就能替掉 bit-bang，彻底解决
"连续刷新几秒后定格"。

## 会话收尾状态（S3 真板，2025）

### 真板已验证可用
- **面板 ST7789 240×240**：点亮、显示我们自己的画面（纯色/竖条/8×16 文字/仪表盘/
  FPS 表），走 bit-bang，整屏 ≈29.1M cycles ≈5.7fps。
  `tests/t_s3_lcd.c6` → `PASS: s3 lcd (bitbang path)`
- **三键 BOOT/VOL+/VOL-**：`tests/t_s3_btn_ui.c6`（单任务局部刷新，长时间可用）、
  `tests/t_s3_btn_ui2.c6`（按键任务 + GUI 任务，生产写法，只在变化时刷）
- **内核**：100Hz tick 抢占正常（blit 期间另一任务实测跑了 49 万次）、
  双核 SMP 三项用例 PASS、shell 输入 PASS
- **上游对照**：IDF v6.0.1 + xiaozhi v2.5.0 源码现场编译，板型
  `CONFIG_BOARD_TYPE_XINGZHI_CUBE_1_54TFT_WIFI=y`，烧板后屏亮 + 三键正常（用户确认）
  → 证明硬件（面板/按键/供电）没问题

### 【已解决，见文末】连续高频刷新几秒后画面定格
- 已排除：OS/调度（单任务也会停）、绘图状态（gfx 字段稳定）、中断屏蔽、分块大小、
  CS 脉冲、降速；数据确实在发（PCNT 数 SCLK/SDA 边沿持续增长）；
  面板是活的（发 DISPOFF 会黑屏）
- 原厂固件（硬件 SPI + DMA）长时间动画正常 → **必须换硬件 SPI**
- 硬件 SPI 进展：`port/s3/panel.c` 已有 `s3_lcd_use_spi2hw(div)` + `hw_xfer()`，
  寄存器偏移已按 `spi_reg.h` 纠正（CLOCK=0x0C、USER=0x10、MS_DLEN=0x1C、W0=0x98），
  配置后置 `UPDATE`、启动前等 `USR` 清零；`tests/t_s3_spi2hw.c6` 可自测
  （PCNT 数 SCLK/MOSI）。
  现状：MOSI 有边沿（说明 SPI 内部在移位），**SCLK 仍未到 GPIO9**，且边沿总数
  远小于应有值（只有极少数 chunk 真的发出）。
- 下一步建议：①单独用 `hw_xfer()` 连发固定 64B 数 SCLK（不掺面板逻辑）定位；
  ②确认本板 SCLK 是否还需要额外 OEN/IO_MUX 处理；③或直接上 GDMA 喂 SPI2。

### 本轮 GUI 收尾结论
- **可用方案（已在真板长期验证）**：`tests/t_s3_btn_ui.c6` —— 单任务主循环 +
  按键按下才局部刷新（每次 ~30~150ms）。板上当前烧的就是这个。
- **多任务版**：`tests/t_s3_btn_ui2.c6`（按键任务 10ms 轮询 + GUI 任务只在变化
  时刷 + 300ms 节流），架构没问题（tick 抢占已验证），但**连续高频刷屏仍会让面板
  在几秒后停止接受像素数据**。
- **硬件 SPI 是正解但没打通**：数据（MOSI）能移位，**SPI 的 CLK 输出信号在
  GPIO9 和对照用的 GPIO45 上都没有波形**（寄存器 gate=7/clock=0x3041/user=USR_MOSI
  全部正确、GPIO 矩阵 OUT_SEL 也正确）。下一步需要：对照 IDF `spi_master`
  驱动跑通后的寄存器快照，或用逻辑分析仪确认 SCLK 是否真的没有波形。

### 【已解决】硬件 SPI 时钟 + GUI "定格"（本轮最终结论）

两个独立的问题，都已修好并真板验证（详见 `docs/s3-panel-bringup.md` §4.6 / §4.65）：

1. **硬件 SPI 打不出 SCLK**（三个叠加的寄存器 bug，`port/s3/panel.c`）
   - `SPI_CLOCK.CLKCNT_L` **必须等于 `CLKCNT_N`**（IDF `spi_ll_master_cal_clock`：
     `l = n`）。我们按"H+L=N"写成 `N/2` → 模块内部照常移位、MOSI 有边沿，
     但 SCLK 引脚 0 个边沿。实测（78kHz，软件当逻辑分析仪）：
     `l=n/2` → sclk9=0 / mosi10=256；`l=n` → sclk9=1024 / mosi10=256。
   - FIFO **低字节先出**（IDF 就是 `memcpy` 进 `data_buf`）。原来按 MSB 打包，
     每 4 字节整组倒序；单字节命令直接变成 `0x00` → 面板黑屏。
   - mode 3 下 `USER.CK_OUT_EDGE` **必须为 0**（置 1 时数据在上升沿更新，正好
     和面板的上升沿采样撞车）。
   - 结果：20MHz 硬件 SPI 正常出图，`tests/t_s3_gui.c6` 连续整屏重绘 1~2 分钟
     画面一直在动；帧 ≈7.2M cycles ≈90ms（含 gfx 绘图）。
     新增用例：`t_s3_sclkdiag`、`t_s3_sclkdiag2`、`t_s3_spiwire`、`t_s3_gui`、
     `t_s3_lcd_hwlive`、`t_s3_hello`。

2. **"连续刷新几秒后定格"的真因是控制台阻塞**（`port/s3/console.c`）
   - `port_putc()` 里两处 `guard > 2000000` 忙等：主机没读串口时 `WR_DONE`
     不自清，**每字节最坏 250ms**，一行 20 字节打印 = **~5 秒**卡住 GUI；
     一旦上位机开始读串口就"自己恢复"（用户实测）。只在按键时打印的版本
     几乎不卡，正好对应"越连续刷越容易定格"。
   - 修法：两处等待上限压到 20000 次（≈1ms），超限直接丢字节，绝不阻塞业务。
     实测：串口不接的情况下连续跑 1~2 分钟无停顿。

下一步（性能，不影响正确性）：SPI 时钟 40MHz、上 GDMA 一次推整帧、
gfx 全屏填充优化；再往后才是原来列的 WiFi/mic/喇叭。

### 【本轮再进一步】上屏改 GDMA + 40MHz

- SPI 时钟 20MHz → **40MHz**（真板目视确认画面干净）。
- 配置域寄存器加脏标记 + `MS_DLEN` 缓存，整屏 1800 个等长块省掉 1799 次 UPDATE。
- `s3_lcd_blit_rect` 去掉逐像素除法（`p/w`、`p%w`，一屏 57600 次 `__udivsi3`）。
- 上屏改 **GDMA**（`port/s3/panel.c` 的 `lcd_dma_*`）。五个坑见
  `docs/s3-panel-bringup.md` §4.68：描述符 owner 位、`OUT_LINK` 相对 DRAM 基址、
  `dma_conf` bit19/20 不能设、多拍之间必须各自 UPDATE、CPU 预灌头 4 字节。
  另有工具链地雷：u32 字节交换会被编译成 `__bswapsi2` 并 TRAP。
- **实测帧率**：污区局部刷新 469k cycles（5.9ms）/帧，整帧 ≈23ms → **约 33fps**
  （起点是 5fps）；大面积刷新（>65KB）自动回落 CPU 通路保证画面正确。
- 还差：整屏 8 拍 DMA 的错位（现用回落规避）、gfx 绘图 1350k 可再优化
  （全屏填充/文字逐像素写）、SPI 80MHz 未试（超 ST7789 串行时钟规格）。

### 【本轮】音频（喇叭 + 麦克风）真板打通进度

**喇叭：已经出声（真板确认）。** `port/s3/i2s.c` 全量重写为 I2S0 TX + GDMA：

- 格式按上游 `NoAudioCodecSimplex`：32bit 数据 / 32bit 槽 / 单声道只左槽 /
  左对齐 / MSB / Philips → 每帧 64 BCLK；16kHz 用整数分频 div=39（XTAL 40MHz）。
- **S3 的 STD 模式其实就是 2 槽 TDM**：IDF 的 `i2s_hal_std_enable_tx_channel()`
  只做一件事——置 `TX_CONF.tx_tdm_en`(bit19)。**少了这一位**，BCLK/WS 照样在跑、
  GDMA 链路 `park=0` 干等、`int_raw` 恒 0、DOUT 一个边沿都没有（就是之前只
  出一声"噗"的真因）。补上后 DOUT 立刻有边沿（0.12 秒 4013 个 = 256 帧 ×16），
  环形播放也就通了（`loop=1` 时把 `out_auto_wrback`(OUT_CONF0 bit2) 打开即可）。
- 老版本 `TX_CONF1=(15<<13)|(1<<7)|(1<<30)`（16bit、半帧 1 个 BCLK）是错的；
  正确的 32bit 槽：`ws_width=31(bits6:0)`、`bck_div=0(bits12:7)`、
  `bits_mod=31(bits17:13)`、`half_sample=31(bits23:18)`、`chan_bits=31(bits28:24)`、
  `msb_shift=1(bit29)`。
- TX_CONF 正确位：`tx_start=bit2`、`tx_update=bit8`、`pcm_bypass=bit12`、
  `stop_en=bit13`、`left_align=bit15`、`tdm_en=bit19`、`sig_loopback=bit27`。
- TX 时钟：`TX_CLKM_CONF` bit29=`clk_en`（模块门控）、bit26=`tx_clk_active`、
  bits28:27=源（0=XTAL 40MHz）、bits7:0=div；`TX_CLKM_DIV_CONF=0`。

**麦克风：时钟已通，数据还没进来（下一步）。**

- 关键坑：**RX 主模式的 BCK/WS 输出走的是另一组 GPIO 矩阵信号**——
  `I2S0I_BCK_OUT=26 / I2S0I_WS_OUT=27`、`I2S1I_BCK_OUT=31 / I2S1I_WS_OUT=32`；
  接 TX 侧那组（22/24、28/29）的话 pad 上永远静态（实测：一条边沿都没有，
  把信号改路由到别的 pad 也一样是 0）。换成 31/32 后 SCK 立刻跑起来，
  边沿数和 TX BCLK 完全一致（62891 vs 62907）。
- 麦克风数据输入是 `I2S1I_SD_IN_IDX=30`（接 GPIO6），这个没错。
- 现状：`rx_conf=0x00089024`（rx_start/tdm_en/mono/left_align 齐全）、
  `rx_conf1=0x3f7fe01f`、RX 时钟在跑，但 GDMA IN 通道（ch2、触发号 4）
  的描述符 `w0` 一个字节都没被回写、`int_raw` 恒 0 → **RX FIFO 没往 DMA 推数据**。
  已排除：pad/GPIO 矩阵、I2S0/I2S1 实例、`mclk_sel` 0/1、`tx_clk_active` 0/1、
  GDMA 各寄存器偏移（都核对过）、描述符 owner/eof/size。下一步：扫 RX 槽配置矩阵
  （tdm/mono/chan_mask/RXEOF_NUM/16bit），再用 SPI3 自环（`GPIO_FUNC102_IN_SEL`
  回灌 MISO）单独验证 IN 通道本身。用例：`tests/t_s3_i2s_rx.c6`。
- 其它已知：S3 的 I2S **没有 CPU 可读写的 FIFO**，收发必须全靠 GDMA；通道分配
  ch0=I2S0 TX、ch1=面板 SPI、ch2=I2S1 RX。GDMA 五个坑见
  `docs/s3-panel-bringup.md` §4.68（描述符 owner、LINK 相对 DRAM 基址 0x3FC00000、
  别开 check_owner、武装完立刻 start）。
- 用例：`tests/t_s3_i2s_duplex.c6`（TX 边沿 + RX 采集 + 客观统计）、
  `tests/t_s3_i2s_arm.c6`（GDMA 武装方式对比）、`tests/t_s3_i2s_rx.c6`（RX 探针）、
  `tests/t_s3_recplay.c6`（BOOT 键"录音→循环播放"演示，等 RX 通了即可用）。

### 【本轮结论】录放全链路打通（BOOT 键：录 5 秒 → 循环播放）

**交付用例：`tests/t_s3_recplay.c6`**（`build/recplay/c6os.bin`）

- 按一下 BOOT：麦克风录 5.0 秒（16kHz、16bit 存储 160KB）→ 自动转入循环播放；
  录音中再按一下提前结束并播放；播放中按 BOOT 重新录。
- 客观数据：`rec stats: samples=80000 peak=675 avg=104`、`play loop bytes=160000`。
- 采样率选 16kHz 是硬约束：**这块板的 MEMS 麦克风在 8kHz 下完全不出数据**
  （实测：8kHz 抓到全是 0，16kHz 才有真实波形），所以不能靠降采样率省内存。
- 内存也不够：16kHz×5 秒×32bit = 320KB > 可用 .bss。因此麦克风仍跑 32bit 槽，
  分块（2 个 DMA 段 = 2046 帧）抓进 8KB 暂存区，取高 16 位压成 16bit PCM；
  喇叭用 I2S0 的 **16bit 槽**模式（`s3_i2s_init16()`，帧 32 BCLK）直接播紧凑
  u16 数组，不展开、不额外占内存。

**五个新踩的坑（都已在代码里注释）：**

1. **DRAM 有一段"密集读写会把 CPU 挂住"的坏区**，就在 `0x3FCD9500` 往后一小段。
   稀疏读写都正常（所以早年的"整段 DRAM 可写"探针全绿），但**逐字**清零到那里
   就静默死：不打印、不进异常向量、十几秒后被看门狗整片复位 → 表现是"串口一个
   字都没有 + 屏幕全黑"。`_start` 清 .bss 正好会踩过去。
   - 诊断方法：`port/s3/start.S` 在清 .bss 前后往 RTC 慢速内存（0x50000000）写
     标记 A0/A1，复位后用 `esptool read-mem 0x50000000` 读；`port/s3/irq.S` 的
     `_vec_default` 会把 EXCCAUSE/EXCVADDR/EPC1 写到 0x50000100，`console.c` 的
     `port_init` 另有 0xB0..0xB3 四个阶段标记。
   - 这条也解释了为什么"只有大 bss 的镜像才会黑屏"：小镜像清不到坏区就进
     `port_init` 了。**约束：`.bss` 必须停在 0x3FCD9500 以下**（`_bss_end` 现在
     0x3FCD8A3C，只剩 ~2.7KB 余量，加缓冲前先看这个数）。
2. **启动期必须关中断**：`_start` 原来把 PS.INTLEVEL 清成 0（开中断），此时 .bss
   还没清、内核结构还没初始化、看门狗也还没关（那是 `port_init` 的第一件事），
   一个中断就能跳进半初始化状态。现在启动期 INTLEVEL=15，由 `s3_irq_init()` 末尾
   的 `rsil 0` 正式打开。
3. **RX 主模式的 BCLK/WS 走另一组 GPIO 矩阵信号**：`I2S0I_BCK_OUT=26` /
   `I2S0I_WS_OUT=27`、`I2S1I_BCK_OUT=31` / `I2S1I_WS_OUT=32`。接 TX 侧那组
   （22/24、28/29）时 pad 上永远是静态的（RX 内部时钟在跑、pad 一条边沿都没有）。
4. **`rx_mono_fst_vld`(RX_CONF bit9) 必须和 `rx_mono`(bit5) 一起置**——IDF 的
   `i2s_ll_rx_enable_mono_mode()` 就是同时写这两位。只置 bit5 的含义是"单声道取
   第二个槽"，而第二个槽的 chan_en 没开 → RX FIFO 一个字节都不推（描述符 owner
   恒 1、GDMA `int_raw` 恒 0）。同理 TX 侧 `tx_mono`(bit5)+`tx_mono_fst_vld`(bit9)
   不开的话，一帧会从 FIFO 取两个样本 → **单声道语音以 2 倍速播放**（放方波听
   不出来，换录音回放立刻露馅）。
5. **`s3_lcd_blit_rect(fb, fb_w, x, y, w, h)` 的 x/y 同时是 fb 内的源坐标**。
   用小文字带（240×16）当画布时，不能把屏幕行号当源坐标传（会越界读到 DRAM 外
   → 取指异常 → 静默死机）；要么用 `s3_lcd_window()` + `s3_lcd_pixels()`（源/目标
   分离，推荐），要么画布开得够大。

**S3 I2S 目前确认可用的寄存器配置（真板）**

- 32bit 槽（麦克风）：`CONF1 = (31<<0)|(0<<7)|(31<<13)|(31<<18)|(31<<24)|(1<<29)`，
  帧 64 BCLK，`div = 40MHz/(64*rate)`；`TX_TDM/RX_TDM = (1<<16)|1`。
- 16bit 槽（喇叭）：`CONF1 = (15<<0)|(0<<7)|(15<<13)|(15<<18)|(15<<24)|(1<<29)`，
  帧 32 BCLK，`div = 40MHz/(32*rate)`。
- `TX_CONF = tdm_en(19) | left_align(15) | pcm_bypass(12) | mono_fst_vld(9) | mono(5)`
  `| update(8) | start(2)`；`RX_CONF` 同构（加 `rx_start(2)`）。
- GDMA：ch0 = I2S0 TX（触发号 3）、ch1 = 面板 SPI、ch2 = I2S1 RX（触发号 4）；
  `RXEOF_NUM` 必须等于描述符 size（字节），否则一拍永远等不到 eof。
- 工具链/环境：CPU 跑在 **40MHz**（XTAL，未开 PLL），`port_cycles()` 是 40MHz，
  算时间别按 80MHz；esptool 用 `--after watchdog-reset` 才能真的复位进应用
  （`--after hard_reset` 在本会话里经常把芯片留在 bootloader 里，看起来像"没输出"）。

---

## 【进行中】WiFi 联网（目标：真板取到 https://qq.com 页面）

设计文档见 **`docs/wifi-plan.md`**（依赖清单、ABI 约定实测、里程碑 A~F、内存约束）。
这里只记"做到哪、下一步动哪个文件"。

### 已完成

1. **音频录放全链路**（BOOT 键录音 → 循环播放）已合并到 main，真板确认有声。
   相关修复：`tdm_en`、RX 侧矩阵信号 31/32、`rx_mono_fst_vld`、
   `tx_mono`+`tx_chan_equal`(bit6)、启动期关中断、DRAM 坏区回避。
2. **WiFi M0**：IDF 闭源库依赖盘点（6 个库、只需外部提供 129 个符号），
   `libphy.a` 已能链进构建（`port/s3/idf_shim.c` 提供 `phy_enter_critical`/
   `phy_exit_critical`/`phy_printf`/`coex_pti_print`/`sprintf` 五个胶水符号）。
   ROM 符号表落在 `port/s3/rom/*.ld`，`link.ld` 里 `INCLUDE`。
   ⚠️ `rom.libc.ld`/`rom.newlib.ld` 必须保持关闭（见 wifi-plan.md §11）。
3. **ABI 可切换**：`Makefile` 里 `S3_ABI ?= call0`（默认 call0，硬件回归通过），
   `make ... S3_ABI=windowed` 切到 windowed。
4. **windowed 基础设施**：
   - `port/s3/irq.S`：向量表改成显式 `.org` 布局 + 补 `_win_ovf4/8/12`、
     `_win_unf4/8/12` 窗口溢出/欠载向量；level-1 入口在 windowed 下改用
     `call8`（参数 a10、PS=INTLEVEL1|UM|WOE）；叶子函数用 `retw`。
   - `port/s3/ctx.S`：windowed 下切换前 `call8 xthal_window_spill`，
     恢复前 `wsr windowstart,1`；`s3_task_tramp` 用 `callx8/call8`。
   - `port/s3/start.S`：windowed 下设 `windowstart=1`、`PS.WOE=1`。
   - windowed 构建命令：
     `make C6_ROOT=/home/winger/c6 BUILD=build/wdup S3_ABI=windowed \
        S3_MAIN=tests/t_s3_i2s_duplex.c6 \
        S3_EXTRA_LIBS=/media/winger/inst_26/esp/esp-idf/components/xtensa/esp32s3/libxt_hal.a s3`

### 卡点（下一步就查这个）

windowed 版能启动并打印 `c6os s3 boot`（说明 start.S + `port_init` 前半段正常），
之后跑飞。RTC 慢速内存现场：

```
0x50000000 = 0xA1        bss 清零完成
0x50000008 = 0xB1        port_init 关完三个看门狗
0x50000100 = 0xBAD0      _vec_default（未处理向量/二次异常）跑过
0x50000104 = 0x00000000  EXCCAUSE = 0
0x50000108 = 0x00000000  EXCVADDR = 0
0x5000010C = 0x40045c06  EPC1 → 落在 ROM 地址
```

`port_init` 里 `s3_irq_init()` 末尾会 `rsil a2, 0` 开中断，所以嫌疑集中在
**第一次 level-1 tick 的中断入口**（`call8` + PS 组合 + 窗口溢出）。

排查建议（按顺序，每步都只改一处）：

1. 临时把 `port/s3/irq.c` 里 `s3_irq_init()` 的 `rsil a2, 0` 去掉（不开中断），
   看 windowed 版能不能跑到 `os_main` 打出 duplex 用例的标题行。
   - 能 → 问题就锁定在中断入口；
   - 不能 → 问题在普通函数调用/窗口机制（`_win_ovf*` 或 `entry/retw` 路径）。
2. 在 `_vec_default` 里多记 `windowbase`、`windowstart`、`ps`（RTC 0x50000110 起），
   判断是"窗口溢出没处理好"还是"跳到了 ROM"。
3. 中断入口先用"只置标志位立刻返回"的空 ISR 验证 `call8`+`rfe` 往返，
   再逐步加回真正逻辑。
4. 检查 `xthal_window_spill` 是否真的被链接进来（`nm build/*/c6os.elf | grep window_spill`）。
5. 复核 `_vec_level1` 里写的 PS 常量 `0x40021`（bit18=WOE, bit5=UM, INTLEVEL=1）。

### 之后的里程碑

- **M1**：`esp_phy_enable()` 跑通（需要搬 IDF 的 `esp_phy/src/phy_init.c` +
  `phy_init_data`，并做内存版 NVS）。
- **M2**：`esp_wifi_init` + `esp_wifi_scan_start` → 串口打印扫到的 AP（射频客观证据）。
- **M3**：连 WPA2 AP（`libwapi.a`）+ 自研 DHCP 客户端拿到 IP。
- **M4**：自研最小 TCP → `http://` 明文页面。
- **M5**：mbedTLS → **`https://qq.com` 页面数据**。

### 环境备忘（这轮新增）

- esptool 只有 `--after watchdog-reset` 能真正复位进应用；`--after hard-reset`
  经常把芯片留在 bootloader 里（表现为"刷完没输出"）。
- 串口节点会在 `/dev/ttyACM0` 与 `/dev/ttyACM1` 之间变化，命令里用
  `P=$(ls /dev/ttyACM* | head -1)`。
- RTC 慢速内存是"复位后不丢"的调试宝地：`0x50000000`=启动阶段标记、
  `0x50000100`=异常现场。读法：
  `sudo esptool --chip esp32s3 -p $P --before default-reset read-mem 0x50000100`
- CPU 主频是 **40MHz**（`port_cycles()` 按 40MHz 算时间），`s3_lcd_delay(n)`≈n/16 µs。

### 【本轮新发现：windowed 跑到哪一步、死在哪个地址】

1. **修掉一个真 bug**：`port/s3/start.S` 原来用 `call0 port_init` / `call0 os_main`。
   windowed 的 C 函数是 `entry sp,N` 进、`retw` 出，用 call0 进去它 `retw` 就会
   退到错误窗口 → 直接跑飞。现在 windowed 下改成 `call8`（`#ifdef` 分支）。
   —— 这条解释了"只打出 `c6os s3 boot` 就没了"（banner 是 port_init 打的，
   port_init 一 return 就炸）。
2. 关掉中断（`port/s3/irq.c` 里 `s3_irq_init()` 的 `rsil a2, 0` 有个
   `#ifndef S3_IRQ_HOLD_OFF` 钩子可临时关）后**仍然**崩，说明问题不在中断，
   而在普通 C 函数调用链。RTC 现场：`0xA1`、`0xB1`、
   `_vec_default` 跑过、`EXCCAUSE=0`、`EXCVADDR=0`、`EPC1=0x403c966d`。
3. `addr2line` 解出 `0x403c966d` = **`pstr` 里的 `l8ui a10, a8, 0`**，而
   `a8` 是从帧里取回的字符串指针，值是 **0**（所以 EXCVADDR=0）。
   看一下 pstr 的汇编就能明白可疑点：
   ```
   pstr: entry a1,144
         s32i a2, a1, 96        /* 参数 a2 存到帧里 */
         addi a10, a1, 88 ; addi a11, a1, 96 ; movi a12,8
         call8 memcpy           /* 把 8 字节从 +96 拷到 +88 */
         l32i a8, a1, 88        /* 取回指针 → 竟然是 0 */
         l8ui a10, a8, 0        /* ← 在这里 LoadProhibited */
   ```
   注意 c6 编译器生成的 C 是这种风格（`build/wdup/c99/t_s3_i2s_duplex.c`）：
   ```c
   union { ... } __c99_frm;
   memcpy(__c99_frm.f + 32 + (-8), &__c99_a0, 8);   /* 取参数地址，拷 8 字节 */
   ```
   即**它依赖"参数在内存里有可寻址的实体"**并且按 8 字节搬运。call0 下没问题，
   windowed 下参数是通过"调用者 a10~a15 ↔ 被调用者 a2~a7"这种窗口别名传的，
   取 `&参数` 会强制落栈槽，这条路径和窗口机制怎么交互需要单独验证。

### 下一步（精确到文件）

1. 先做**最小 windowed 验证**：写一个只有
   `pstr` / 一个带指针参数的函数 / 一个返回值的极小用例（比如打印 3 个数），
   确认"windowed 下 c6 生成的 C 能不能正确传指针参数"。
   - 若不行 → 需要改 c6 代码生成器的参数处理（`__c99_frm` 那套），
     或者让 c6 输出改成 `-mno-windowed` 风格不取参数地址（工作量大）；
   - 若行 → 说明是别的函数（如 `memcpy` 在 windowed 下的行为）把参数弄丢了。
2. 检查 `rt/c6rt.c` 的 `memcpy` 在 windowed 下被调用的寄存器约定
   （调用点用 a10/a11/a12 ✓ 与实测一致），必要时换成内联/汇编实现。
3. windowed 能跑到 `os_main` 之后，再按 wifi-plan.md §11 的顺序回到中断入口。

### 【本轮补充实测】关中断后仍然崩 → 不是中断，是普通调用/参数

- 新增 `Makefile` 变量 `S3_CDEFS`（例如 `S3_CDEFS=-DS3_IRQ_HOLD_OFF` 可先不开中断）。
- 新增最小用例 `tests/t_s3_abic.c6`（只做：打印、`slen("hello")`、`add3(1,2,3)`、
  `mix("abcd",10)`），windowed 下**连第一行 `abic 1: plain` 都打不出来**；
  关中断（`-DS3_IRQ_HOLD_OFF`）也一样 → 与中断无关。
- RTC 现场：`0xA1` / `0xB1` / `_vec_default` 跑过 / `EXCCAUSE=0` / `EXCVADDR=0` /
  `EPC1=0x403c9675`（在 `pstr` 里）。注意 `0xB1` 说明**最近一次复位**是在
  port_init 的 USB 段就死了（0xB2 还没写），说明现象是非确定性的（复位循环里
  每次死的位置略有不同）—— 典型的栈/帧被踩，而不是一个固定的坏指令。

**下一轮的第一步（很小的实验，能定性）**：把 `tests/t_s3_abic.c6` 里的 `pstr`
改成不取参数地址的写法（比如直接 `port_putc` 逐字符打一个写死的字符串、
参数用 `u32` 而不是指针），看 windowed 下：
- 纯 `u32` 参数调用是否正常 → 正常则问题在"取参数地址 + 8 字节 memcpy"这个
  c6 代码生成模式与 windowed 帧布局的冲突；
- 若 `u32` 也乱 → 是窗口/栈帧整体布局问题（`entry` 帧与 `__c99_frm` 的对齐）。

若最终确认是 c6 代码生成器（`/home/winger/c6/tcc/c6`）的参数处理与 windowed
不兼容，那么这条路要么改 c6 的输出（工作量在编译器侧），要么放弃 windowed
（= 放弃 IDF 闭源 WiFi 库）。这一步必须在做 M1 之前定下来。

### 【本轮重大进展】ABI 桥跑通 + 路线修正（务必先看这条）

**别再试图整体迁移 ABI 了**：实测 c6 生成的函数在 windowed 下必然坏（它用
`memcpy(frm+off, &param, 8)` 一次拷 8 字节来取参数，假设参数在栈上连续排列，
windowed 下不成立，`add2(1,2)` 直接返回 0）。c6 编译器是二进制改不了。

**改成 ABI 桥架构（已真板验证可行）**：

| 文件 | ABI | 作用 |
|---|---|---|
| 其余所有代码（c6 + 我们的 C + 内核） | **call0（不动）** | 零回归风险 |
| `port/s3/win_island.c` | windowed | IDF 闭源库 + 它们的 C 胶水放这里 |
| `port/s3/idf_shim.c` | windowed | blob 要的胶水符号（临界区用内联汇编，避免跨 ABI 调用） |
| `port/s3/win_bridge.S` | call0（汇编） | 跨 ABI trampoline：参数→a10~a15、`call8`、返回值从 a10 取；临时开 `PS.WOE` |

真板证据（`tests/t_s3_abic.c6`，`build/wphy2`）：
`ABC` / `L2 port_puts ok` / `L3=3` / `L4 put1 ok` / `L5 win=1003` / `abic done`
—— 其中 `L5` 就是 call0 代码经桥调到 windowed 孤岛函数并拿到正确返回值。

**新卡点**：把 `libphy.a` 一起链进去（孤岛版，`-DS3_WITH_LIBPHY`）后，
镜像连 `_start` 都进不去（串口只有 ROM 的 `load:` 两行，RTC 标记是乱值）。
- 不链 libphy → 正常；只有 libphy（配 call0 胶水）→ 也能启动；
- 所以是"windowed 孤岛 + libphy"组合才炸。ELF 的 `_vecbase`/`_start`/段表/entry 都正常。
- 下一轮先查：libphy 的 `.iram1` 等**孤儿段**是否被塞到不该去的地方
  （试 `-Wl,-Map=...`、`-Wl,--orphan-handling=warn`）、
  再试常规镜像（去掉 `--ram-only-header`）、
  再试"只链 libphy 的单个 .o"逐步加。

---

## Alpine HTTPS（已通过）

`make check-alpine-wget` 已通过（Alpine busybox `wget https://qq.com` 下载
119KB 并打印 `wget-https-ok` / `wget-done`）。一路修掉的真实 bug：

1. **`include/los/net.h`**：`LOS_NET_BUF_SIZE` 512→1600。原值扣掉 `LOS_NET_HDR_ROOM`
   后只剩 448 字节，e1000 收到 TLS ServerHello 的 1024 字节帧时直接丢弃，
   `SSL_connect` 永远等不到响应（pcap 实证）。缓冲池 16→8 以守住 stage2 的
   `0xA0000` 上限。
2. **`kernel/net/tcp.c6`**：`TcpInput` 以前把整段 `plen` 都 ACK 掉，即使
   `tcp_rx_append_()` 因接收缓冲满只存下一部分——被 ACK 的数据永久丢失。
   现在只 ACK 真正写入的字节；`TcpSockRecv` 读走数据后立刻发窗口更新 ACK；
   `tcp_xmit_` 改为通告真实空闲窗口 `TCP_RXBUF - rx_len`（原固定 `TCP_WIN`
   在缓冲满时仍喊 1024，对端猛发导致数据反复被丢，只能按 RTO 蠕动）。
3. **墙钟与镜像布局**：x86 增加 CMOS RTC（`port_wallclock_sec`），
   `time`/`gettimeofday`/`clock_gettime(REALTIME)` 统一走它
   （固定 1700000000 会把当前证书判成 not-yet-valid）；
   `stage2.ld` 丢弃 `.eh_frame` 给 BSS 腾出空间。
4. **`port/x86_64/mmu.c`（`free()` 附近 SIGSEGV 的真凶）**：惰性匿名页第一次
   缺页后 LAZY 标记仍留在 VMA 里，之后每次 `copy_*_user` 走 `lx_user_ok` →
   `lx_vma_fault_range` 都会再次 `port_as_map_zero`。该函数会先还掉旧页框再挂
   新零页，把用户刚写进去的堆数据（malloc chunk header 等）整页抹掉。加
   `mapped_leaf_`：叶子页已映射就直接返回，不再重复清零。
5. **`linux/afunix.c`（socketpair 死锁）**：`wget` 写完请求会对 socketpair
   `shutdown(SHUT_WR)`，但对端 `recv` 只认“对端对象消失”，不认
   `peer->shut_wr`，于是 `ssl_client` 永远阻塞在 stdin；父进程又在等子进程
   输出，两边都不泵网卡。现在对端半关闭按 EOF 返回 0。
6. **`linux/afunix.c`（阻塞 send 的 EAGAIN）**：socketpair 队列只有 8 槽，
   `ssl_client` 往 stdout 写解密数据时队列满，`send` 直接回 EAGAIN，busybox
   把它当致命错误退出。现在阻塞 fd 的 `send/sendmsg` 等槽位（recv 腾出槽位
   时 `lx_unix_wake`），非阻塞 fd 才回 EAGAIN；`lx_unix_poll` 只在真有槽位时
   报 POLLOUT。
7. **`linux/proc.c`**：`poll` 的 `revents` 只保留调用方请求的事件
   （ERR/HUP/NVAL 永远报）。以前把 TCP socket 常置的 POLLOUT 也写回去，
   只等 POLLIN 的 `ssl_client` 立刻返回、`read()` 拿 0 字节当网络 EOF；
   `fork` 不再主动让子进程先跑，避免 SSL helper 抢在父进程写请求前行动。

> 交互式 shell 的 cwd `/` 是只读 initramfs：直接 `wget https://qq.com` 现在
> 能完成握手并跟随跳转，但会停在 `can't open 'index.html': No such file or
> directory`。要真正落盘请用 `wget -O /data/qq.html https://qq.com`，`/data`
> 是挂载点，`cd /data` 已经能进去（见下一节）；别把下载落到 `/tmp`，那里只有
> 8KB ramfs arena，大文件会报 `Out of memory`。

---

## Alpine curl（真实 libcurl + c-ares，已通过）

`make check-alpine-curl` 通过：minirootfs 里装入 Alpine 官方 `curl 8.14.1-r2`
及完整闭包（14 个包 / 约 5.03MB 解包后：curl、libcurl、c-ares、
ca-certificates、brotli-libs、libidn2、libpsl、libunistring、nghttp2-libs、
zstd-libs，其余 musl/libssl3/libcrypto3/zlib 来自 minirootfs）。guest 里
`curl -sS -o /data/qq.html https://qq.com` 完成 DNS + TLS + HTTP，落盘非空
（`curl-version-ok` / `curl-https-ok` / `curl-file-ok` / `curl-done`）。

1. **`tools/fetch-apk.py`（新文件）**：minirootfs 没有 apk 工具链、宿主也不是
   root，`apk add --root` 走不通。脚本直接抓 `APKINDEX.tar.gz`
   （main+community），解析 `depend` 里的 `so:`/`p:` 依赖算闭包，再下载
   `.apk`（gzip tar，成员就是文件本身）并按包名+版本缓存；跳过 rootfs 里
   已装的包（对比 `/lib/apk/db/installed`），只解出数据成员（跳过
   `.PKGINFO`/`.SIGN.*`），symlink/hardlink/目录/0755 权限都处理。marker
   文件 `.extra-pkgs` 放在 rootfs 内，rootfs 重建（`rm -rf`）才会重装。
2. **`Makefile`**：新增 `ALPINE_REPO`、`ALPINE_EXTRA_PKGS ?= curl`、
   `ALPINE_PKG_CACHE`；`$(ALPINE_EXTRA_MARK)` 挂进 `$(ALPINE_CPIO)` 依赖。新增
   `x86-alpine-curl` / `check-alpine-curl`（`-cdrom curl.iso`、
   `-nic user,model=e1000`，日志断言上面四个 tag）。
3. **SAL 名字查询（`include/los/sal.h`、`kernel/sal.c6`、
   `kernel/net/sal_{udp,tcp,raw}.c6`、`kernel/net/{udp,tcp}.c6`）**：SAL 原来
   没有 `getsockname`/`getpeername`，而 c-ares 1.33 的
   `ares_conn_set_self_ip()` 用 `getsockname` 判定地址族，看到 family=0 直接
   `ARES_ECONNREFUSED`（curl 立刻报 `(6) Could not resolve host`）。`SalProto`
   补 `getsockname`/`getpeername` 两个槽（UDP/TCP/RAW 都实现）；UDP `connect`
   顺带做 Linux 的隐式 bind（临时端口 49152 起），本地地址取出口网卡 IP、对端
   取 `rip/rport`；`linux/socket.c` 的 `lxs_name_` 改为真正查 SAL 并输出
   `sockaddr_in`（AF_UNIX 回 family=1 的空路径）。
4. **`linux/socket.c`（socklen_t 踩栈 —— DNS 应答被丢的真凶）**：
   `recvfrom`/`accept`/`getsockname` 以前用 `*(u64 *)addrlen = 16` 写长度，
   而 Linux 的 `socklen_t` 是 **4 字节**：多写的 4 个 0 正好盖掉调用方栈上
   紧邻的变量。c-ares 的 `read_udp_packets_fd` 里 `fromlen` 后面就是源地址
   结构，`same_address()` 看到 family 被清零，把每个合法 DNS 应答都按
   "源地址不符"静默丢弃（查询每 ~2s 重发，3 次后 curl 失败；内核打印能看到
   收到 67 字节合法应答却仍超时重发）。三处统一改成
   `*(u32 *)addrlen = 16u` 后一次通过。
5. **`tests/t_iso_alpine.c6`**：新增 `C6OS_ALPINE_CURL` 分支（版本、HTTPS
   下载、文件非空、结束四个 tag）。

> 排查提示：guest 里 `curl --resolve qq.com:443:112.60.14.252 ...` 能绕过 DNS，
> 先用它区分"TLS/HTTP 坏了"还是"DNS 坏了"；`curl --version` 能打印不代表 DNS
> 可用（c-ares 只在真正解析时才建 socket）。

### 补丁：`curl` 打终端报 (23) + TCP 选项 errno 22（已通过）

上面四个 tag 只覆盖 `-o` 落盘。用户在 guest 里直接 `curl -v https://qq.com`
会看到每建一次连刷四行 `Could not set TCP_NODELAY: Invalid argument` /
`Failed to set TCP_KEEPIDLE on fd N: errno 22`，以及
`curl: (23) Failure writing output to destination, passed 137 returned 0`。
两处都是内核的锅：

1. **`port/x86_64/user_entry.S`（写不出去的真凶）**：`x86_ret_to_user` 以前
   `popq %r10` 把帧顶的"用户 RSP"装进 R10 就直接压给 iretq，返回用户态时
   **R10 变成本进程的栈指针**。Linux 的 `syscall` 只破坏 RCX/R11，R10 是普通
   参数寄存器；musl 的 `__stdout_write` 恰好把要写的 len 存在 R10 里跨
   `ioctl(TIOCGWINSZ)` 保住（反汇编 `ld-musl-x86_64.so.1`：
   `mov %rdx,%r10` → `syscall` → `mov %r10,%rdx`），于是 `__stdio_write`
   建出的第二个 iovec 是 `{body, 用户RSP}`，`lx_user_ok` 判 EFAULT、
   `fwrite` 返回 0，curl 报 (23)。改成 `pushq 8(%rsp)` 直接按内存操作数取
   帧里的用户 RSP，不借任何通用寄存器（压 SS 之后该格偏移 8，x86 的
   `PUSH m` 源地址按压栈前的 RSP 算，已用宿主小程序验证过）。
   **排查手法**：在 `lx_proc_writev` 里临时打印 fd/cnt/iov/rsp 和 iovec
   内容，能看到 `len=0x7fffffffd400` 正好等于 `rsp+0x70`
   （= `__stdout_write` 调 `__stdio_write` 时的 RSP），指向 R10 被覆盖。
2. **`linux/socket.c` `lx_sock_setsockopt`**：以前只认 `SOL_SOCKET`，curl 对
   `IPPROTO_TCP` 设 `TCP_NODELAY`(1) / `TCP_KEEPIDLE`(4) / `TCP_KEEPINTVL`(5)
   / `TCP_KEEPCNT`(6) 全被判 `EINVAL`。C6 的 TCP 没有 Nagle/keepalive 可调，
   按"选项存在但不生效"收下回 0；其它 level 按 Linux 语义回
   `ENOPROTOOPT`(92)（`include/c6os/linux_abi.h` 补了这个 errno）。SAL 侧
   本来就接受（TCP 的 `salt_setopt` 是空实现），以前只是被 ABI 层挡住。

`tests/t_iso_alpine.c6` 的 curl 脚本补一条
`curl -sS https://qq.com && echo curl-tty-ok`（只有它走 `fwrite` → stdout，
`-o` 绕开了这条路径，所以 M64 当初没发现），`Makefile` 的 tag 断言跟着加
`curl-tty-ok`；`make check-alpine-curl` 五个 tag 全绿。

> 已知缺口（与本条无关，未修）：shell 的 `> /data/xxx` 重定向对 fd 0/1/2 目前
> 不生效（写仍然直接进终端），要落盘请用 `curl -o /data/xxx`。

---

## 挂载点语义（cd / df，已通过）

`/data` 是运行时挂上的 FAT16：stat/open/access 一直会查挂载表，但 `chdir`
只查 initramfs 的扁平表，交互式 shell 里 `cd /data` 报
`can't cd to /data: No such file or directory`；`/proc/mounts` 又是写死的
rootfs+tmpfs，`df -h` 根本列不出 /data。三处一起修：

1. **`linux/fs.c` `lx_fs_chdir`**：`fs_find` 失败后按 `vfs_owns_` 再查一次挂载
   表，`LOS_FsStat` 确认是目录就把挂载路径写进 cwd（cwd 存的是不带前导 '/'
   的相对路径，之后的相对 open/stat 自然落到挂载点下）。
2. **`linux/fs.c` `proc_mounts_`**：按 `g_os_mounts` 逐项输出
   （`/dev/<dev> <挂载点> <fs 类型> rw 0 0`）；rootfs 与 proc 两个虚拟项单独补。
3. **statfs 按挂载点报数**：新增 `LosFsStatFs` + `LOS_FsStatFs`，ramfs 报
   arena（8KB）、fatfs 按扇区扫 FAT1 数空闲簇；`statfs(2)` 解析路径，
   `fstatfs(2)` 拆成单独实现（原来两者共用"忽略路径"的版本，fstatfs 能跑
   纯属巧合，a0 其实是 fd 不是指针）。

验收：`check-linuxabi-m15` 增加 `chdir("/tmp")`（m15 的 initramfs 里没有 /tmp
目录项）+ chdir 后的相对路径读写 + `/proc/mounts` 含 `/tmp` + statfs 不再是
256MB 兜底常量；`check-alpine` 的脚本增加 `cd /data && echo cdok > cdok.txt`
和 `df -h`，断言日志里出现 `^/dev/ata0 .* /data$`。

这三处改完，Alpine 内核镜像（flat.bin + `.bss`）正好越过 0xA0000，链接期 ASSERT
直接拦住：`stage2` 基址原来在 0x20000，而 stage1 只占 ~200B，中间 60KB 是纯空洞。
把 `stage2.ld`/`stage1.ld` 的基址下移到 0x11000、`stage1.S` 的远跳改成 `$0x11000`
后，`.bss` 末尾从 0xA0CF8 回到 ~0x92000，flat.bin 从 ~252KB 降到 192KB（也顺手给
boot16 的 0x4FB00 读入上限腾出余量）。

---

## 时间口径与等待里的信号（ping 间隔 / Ctrl-C，已通过）

现象：`ping 8.8.8.8` 每 5 秒多才出一个应答（`-c 3` 要 11 秒才收尾）；`ping` 里按
Ctrl-C，串口立刻回显 `^C`，可统计信息要再等 3～5 秒才打出来，期间终端像死了
（要等下一次按键才有反应）。三个独立的根因：

### 1) 自旋等待把信号压到预算末尾（`linux/socket.c`）

`lx_net_spin_` 是"本进程泵网卡"的忙等：收包只能由阻塞的那个进程自己
`lx_net_pump()`，所以 recv 不能真阻塞，只能一轮轮泵。M60 给它加的收尾条件是
"预算 `LX_NET_SPIN_MAX = 500000` 轮烧完、且没有挂着的 alarm 时，**若有 pending
信号**就返回 EINTR"（先回用户态让 handler 跑）。问题在于"预算烧完"是前提：

- busybox ping 的节奏完全靠 `setitimer(ITIMER_REAL)` + SIGALRM（handler 里发
  下一个包，见 networking/ping.c 的 `sendping_tail`）。闹钟 1 秒到点，进程正
  卡在 `recvfrom` 的自旋里，而自旋要等 500000 轮烧完才收尾 —— TCG 下每轮约
  11µs，合计 ≈5.5s，这就是"5 秒多"的来源。
- Ctrl-C 同理：SIGINT 早就 pending（`lx_proc_wait_intr` 因为 busybox 用
  `signal()` 装 handler、带 SA_RESTART，一直说"继续等"），照样要等预算耗尽。
- `ping -c 3` 的 11 秒不是 3 个间隔，是 2 次预算。

补丁：把"有 pending 信号"的检查提到循环**最前面**（`lx_proc_sig_pending` 的
注释本来就写着"哪怕带 SA_RESTART 也必须先回用户态让 handler 跑一次"），预算
只留给"真没数据"的兜底（m18 依赖的 EAGAIN 行为不变）。`poll`/`select`/
`epoll_wait`/`lx_tty_read` 的等待循环同样改成 `wait_intr() != 0 ||
sig_pending() != 0`，否则在这些地方等信号一样得等到超时。

### 2) TSC 不是 1GHz，所有纳秒换算快 2.2 倍（`port/x86_64/irq.c`）

`port_cycles()` 直接返回 `rdtsc`，而上层一律按"1 计数 = 1ns"在算
（alarm/itimer/timerfd、`clock_gettime`、`/proc/uptime`、socket 自旋预算、
fs mtime）。这台 Xeon 的 TSC 是 2.2GHz：补丁 1 之后 ping 的节奏确实跟着闹钟
走了，但 1s 的闹钟 0.46s 就响 —— 还差 2.2 倍。同一个根因还让 `sleep 3` 只睡
1.4s、`date +%s` 比墙钟快 2.2 倍、ping 显示的 `time=` 也放大 2.2 倍
（92ms 其实是 42ms）。

补丁：启动时（`x86_irq_init` 里、开中断之前）用 **PIT 通道 2 单次计数**标定：
通道 2 的 gate（port 0x61 bit0）拉高后从 65535 递减，1193182/65535 ≈ 54.93ms
后 port 0x61 bit5（timer 2 OUT）拉高；量 4 段共 ~220ms 反推 TSC 频率。实测
**2194MHz**（基频 2.2GHz）。`port_cycles()` 改成 `(rdtsc * mul) >> 32` 的定点
换算输出 ns（128 位中间值，clang 出 mulq/shrd，没有 libcall）；标定失败或结果
离谱就退回 1GHz 老口径，行为不变。启动日志多一行
`tsc: 2194 MHz（port_cycles 口径 = ns）`，时间对不对一眼可查。

### 3) `sigtimedwait` 的时间单位笔误（`linux/sig.c`）

`sigtimedwait` 的截止时间按**微秒**算（`sec*1000000 + nsec/1000`），可口径是
ns —— 超时短了 1000 倍（m55 那个 20ms 超时实际只等 20µs）。顺手改成
`sec*1000000000 + nsec`。

### 验收

`make check-alpine` 通过（回归）；交互式客机复测：

- 启动日志打出 `tsc: 2194 MHz`；
- `ping -c 3 8.8.8.8` 的应答在宿主时间戳 18.08 / 19.08 / 20.08 → 间隔 1.00s，
  统计在同一瞬间打出；`time=` 42ms（和 slirp 的真实 RTT 相符）；
- `date +%s` 跨 `sleep 3` 差 3（23.52 → 26.52，墙钟 3.00s）；
- `ping 8.8.8.8` 里按 Ctrl-C：`^C`、统计、提示符全在同一瞬间出，随后
  `echo AFTER_C` 正常。

---

## 发布回归记录（2026-11-23，v0.1.0）

main 在发布准备期间前进了 300 余个提交（windowed ABI 迁移、闭源 WiFi 库、lwIP、
TLS 1.2/HTTPS 客户端，见 docs/wifi-plan.md §1063 起）。发布分支已合并 main
（`eb696c0`），以下门禁全部在合并后的树上重跑：

| 门禁 | 结果 |
|---|---|
| `make check-host` | PASS（全部 host 单测） |
| `make check-all` | PASS（check-host + x86-64 裸机 + rv32/rv32bare 构建） |
| `make check-linuxabi-all` | **56 PASS / 0 FAIL**（完整重跑，RC=0） |
| `make s3` | PASS（无需外部 `/tmp/wstub.o`；`chkimg: OK（2 个 flash 段）`） |
| `make wifi` | PASS（`S3_WITH_WIFI` + 闭源 libnet80211/libpp/libphy 全链） |

环境限制（不属于仓库回归）：

- `make check-sim` 需要 `~/risc6/build/risc6`，本机未安装；`qemu-riscv32` 只验证了
  `rv32 hello`。`rv32-sched`/`rv32-tick` 走机器态 `mret`，qemu user-mode 报非法
  指令（按设计由 risc6 覆盖）。
- 真板 L4（S3 烧写/长稳）不在本机执行，按 `docs/porting-esp32s3.md` 上板。

本轮修复的 CI 断点：`8fddd42` 做了 S3 专有诊断埋点的宏隔离、`C6OS_VFS=0`
的 L1/L2 构建、S3 默认内核缺 `mutex/event` 与 `os_queue_try_*`、基线 `make s3`
的 WiFi 桩、M35 缺失的 ELF 构建规则。合并 main 时又处理了它带入的同类断点
（`eb696c0`）：`make_ready`/`unblock`/`os_task_wake_first_id` 的 RTC 裸写与
`port_putc` 轨迹、`port_task_ctx_check` 均改由 `C6OS_S3_DIAG` 隔离，并为新增的
`__real_*` --wrap 目标补了普通构建的桩。此前这些断点会让 `check-host`、
`check-all` 和 Linux ABI 的 L1/L2/M35 直接失败，与功能代码本身无关。

---

## wasm 页面 GUI（Wayland-per-canvas，W 线）

> 设计文档：[docs/wasm-page-gui-wayland.md](wasm-page-gui-wayland.md)。施工方式：独立分支 `feat/wasm-page-gui-wayland`（从 `main` 切出），每个里程碑一个提交；先提交失败测试（RED），再提交实现（GREEN）。
> **接口契约 v2（normative）**：[docs/wasm-page-gui-contract.md](wasm-page-gui-contract.md) —— 文件归属、`rt.waylandEndpoints` 的 endpoint API、传输无关服务端内核（`attachClient()/push(bytes,fdTokens)/poll()` + `postMotion/postButton/postKey/postResize`）、每 toplevel 一个 canvas 的像素/输入回路、以及上一轮遗留 RED 测试的采用口径。

### 里程碑与验收

| 里程碑 | 任务 | 验收命令 | 结果口径 | 状态 |
|---|---|---|---|---|
| **W1** | adapter syscall 层：socket(41) AF_UNIX、connect(42) wayland path、memfd_create(319)、ftruncate(**77**；76=truncate、285=fchownat)、mmap(9) MAP_SHARED+fd、SCM_RIGHTS（sendmsg 46 / recvfrom **45**，客户端不发 recvmsg 47）、sched_yield(24) no-op | `node tools/ci/run-node-suites.mjs --only wayland-sys` | PASS：wl_demo 的 syscall 序列在 adapter 里逐条答对 | **完成**（`819838ce`；94 checks，0.27–0.32 s；`sockopt`/`pipe2`/`wget-tls`/`shell-netfs`/`tty-freeze` 零退化） |
| **W2** | JS Wayland 服务端 `web/x64-alpine/web/wayland-server.mjs`：c6wl wire 方言（镜像 `user/c6wl/c6wl.c` 语义），registry/bind、compositor/shm/seat/xdg_wm、surface attach/damage/frame/commit、buffer release、wl_callback.done+`display.delete_id`、pointer/keyboard enter+`pointer.frame`、16.16 定点坐标、wl_display.sync | `node tools/ci/run-node-suites.mjs --only check-wayland-server-node` | PASS：服务端回放 wl_demo 消息序列，configure/frame done 事件正确 | **完成**（`6edad52a`；771 行零依赖内核，83 checks，0.05 s） |
| **W3** | page 集成：`page.js` + `worker.js` + 新 `gui-layout.mjs`，**每个 xdg_toplevel 一个 `<canvas>`**、SAB 双缓冲帧环（worker→main）、rAF blit（putImageData）、cascade 放置/点击聚焦/close、input event → server | `node tools/ci/run-node-suites.mjs --only check-gui-page-node` | PASS：canvas 像素非空，3 帧渲染序列正确 | **完成**（`95bb2aec`；142 checks，0.13 s；`tty-freeze`/`tty-nested`/`single-file-boot` 零退化。遗留一条标记 todo 的断言：`build-x64-alpine.mjs` 还没 stage `gui-layout.mjs`/`wayland-server.mjs` → W4 修） |
| **W4** | wl-demo 分发 + E2E：lift wl-demo.c（x64lang direct backend，**编译不能带 `-s`**，见 [wasm-gui-w4-lift-findings.md](wasm-gui-w4-lift-findings.md)）、分发（module store 或 PROGRAMS[]）、真浏览器窗口 + 3 帧 + 输入 | `node web/x64-alpine/tests/check-gui-page-chromium.mjs`（先 `node tools/wasm-browser/build-x64-alpine.mjs` stage） | 窗口出现 + 3 帧渲染 + 输入生效 | **完成**（`268a034e`。分发走 module store：`?wlDemo=<url>` → `installExtraProgram()` 往已解析容器追加 `kind:"program"` 行，容器字节不变；chromium 实测 15 项 ok、exit 0：legA 按 W4 原命令 `wl-demo --socket=/run/user/0/wayland-0 --width=320 --height=200` 装/exec/exit 0 且映射出一个 canvas；legB 1600×1200 三帧落到 canvas，绿方块 `x0 = 100/300/500`、`y=300` 行红 1480 px / 绿 120 px、退出后窗口消失；legC pointer/key 3/3 进层队列。**诚实边界**：wl-demo 曾经只能经 `?wlDemo=` 安装；现在**默认路径是固件自带**——`build-uya-image.mjs` 的 `PROGRAMS[]` + 新的 `--program-elf` 把 `tests/linux/wl_demo.c` 的静态 ELF（745,704 B，`gcc -static -Os`，**不能带 `-s`**）装进 rootfs 树并追加一行 `kind:"program"`（模块 9,189,719 B，闭包为空），容器随之 23,444,205 → 24,337,385 B gz，`?wlDemo=` 降为覆盖手段；默认路径（URL 不带 `wlDemo`）的浏览器证据见 `web/x64-alpine/tests/check-firmware-wl-demo-chromium.mjs`；后来 `wl-input-demo` 也按同一配方进了固件（第 9 行 `/usr/bin/wl-input-demo`，模块 9,198,069 B，容器 24,337,385 → 25,232,688 B gz），默认路径（URL 不带 `wlInputDemo`）的 leg 在同一个 chromium 套件里；wl_demo 只 bind `wl_seat` 不建 pointer，legC 证到"页面→层队列"而非"app 读到输入"；已死 endpoint 每 pump 重复 attach/detach 已修，见 W5） |
| **W5** | 收口：① `make wl-demo` 逐字节复现固件行（不留第二份 wl-demo）② 交互式客户端 `tests/linux/wl_input_demo.c`（bind `wl_seat.get_pointer/get_keyboard`，按指针坐标重画）③ `chromium-gui-page` 进确定性门 | `make wl-demo && make wl-input-demo`；`node web/x64-alpine/tests/check-gui-page-chromium.mjs`；`node tools/ci/run-node-suites.mjs --only chromium-gui-page` | 两个 app 两个 canvas + 注入坐标全部命中 + 两个进程 exit 0 | **完成**（`cef2f56a`，合并自 sub-24/sub-26）。`make wl-demo` 断言模块 = 固件行 `9,189,719 B / sha256 d748398b3b17b04664a8dc57e955396e493d8d4a892a717b645daca87ea0dfd2`（ELF 745,704 B），漂移即失败；`make wl-input-demo` 产出 `9,198,069 B / 786fffaf…`。浏览器 legD 实测：两个 canvas `["160x160","1600x1200"]` **同时存在**，注入 `[20,20] [60,40] [100,80]` 三次后读回方块左上角正好是这三个坐标（每次 green 400 px），两个 guest 都 `wait4 status=0`——这是"app 真的读到输入"的第一份证据（wl_demo 只 bind `wl_seat`，从不 `get_pointer`）。node 侧 `check-gui-page-node` 182 ok / 0 fail，第 11 节把同样的坐标从 guest 内存里读出来（`["0,0","0,0","20,20","60,40","100,80"]`）。顺手修掉两个真 bug：`gui-layout.mjs` 以**最后一次发布的 buffer 尺寸**为窗口几何（否则 160×160 与 1600×1200 每 pump 互切、每次 resize 清空 canvas）；`gui-layout.mjs` 的 timeline 日志改为 `createGuiLayer({trace:true})` 才打。**已知问题（不在 W 线，已定位未修）**：adapter 在 wayland pair 端上有两个等待缺陷——`recv(MSG_DONTWAIT)` 没把标志传下去（`adapter.mjs:7368-7374` 调 `pairRead` 5809-5828 只看 `ep.nonblock`），`poll()` 丢掉调用者超时（`8905-8910` 未传 `maxWaitMs`，实测 `poll(fd,1,120)` 走 120,001 ms 且期间跳过驱动 GUI pump 的 `_idleOnce()`）。复现脚本：`web/x64-alpine/tests/diag-input-demo-wire.mjs`（证明服务端 wire 正确：18 请求 / 39 回复）与 `diag-input-demo-sys.mjs --slow`（证明 D1/D2），两者**未**注册进 CI |

### 施工顺序（TDD）

1. **W1 RED**：先提交失败测试 `check-wayland-sys-node.mjs`（注册进 `tools/ci/run-node-suites.mjs` SUITES[]），再提交 adapter.mjs 实现（GREEN）。
2. **W2 RED**：先提交失败测试 `check-wayland-server-node.mjs`，再提交 `wayland-server.mjs`（GREEN）。接口契约：server attach 到 socketpair endpoint，读 bytes + fds from pair ancillary queue，写响应回；匹配 adapter.mjs 的 `pairEndAt`/`pair.q` 机制。
3. **W3 RED**：先提交失败测试 `check-gui-page-node.mjs`，再提交 page.js/worker.js 集成（GREEN）。依赖 W1 + W2。
4. **W4**：lift wl-demo.c + 分发 + E2E。依赖 W3。先 module store（fast），后 PROGRAMS[]（canonical）。

### 边界与不承诺

- **不碰**：W1 只改 adapter.mjs + 新测试；W2 只写 wayland-server.mjs + 测试（不碰 adapter.mjs）；W3 只改 page.js/worker.js + 测试；W4 只改分发机制 + E2E 测试。
- **不承诺**：GTK/SDL/Chrome（lifter 只接受小 C 程序）；GPU 加速、WebGL、音视频硬解；跨进程共享内存（app 内存是 worker 侧 instance 导出 memory，服务端直接读）。
- **诚实边界**：bind/listen/accept 仍 -ENOSYS（内核拒绝 43/50）；服务端语义镜像 c6wl.c，不发明可达性。
- **已知缺陷（W 线外，已定位未修）**：adapter 在 wayland pair 端上 `recv(MSG_DONTWAIT)` 仍会阻塞（标志没传进 `pairRead`，`adapter.mjs:7368-7374`/`5809-5828`），`poll()` 忽略调用者超时（`8905-8910` 未传 `maxWaitMs`，`poll(fd,1,120)` 实测 120,001 ms，期间跳过驱动 GUI pump 的 `_idleOnce()`）。W5 的客户端靠"poll/阻塞 recv 交替"绕开，但任何依赖短超时或非阻塞读的 Wayland 客户端都会踩到；复现见 `web/x64-alpine/tests/diag-input-demo-sys.mjs --slow`。
- **其他未承诺**：没有 keymap fd（`wl_keyboard.keymap` 不发）；整帧拷贝、无 damage 矩形；无 scale/堆叠/槽位驱逐；`?wlDemo=` 不能覆盖固件里已有的同一路径（`installExtraProgram()` 拒绝重复安装，需用 `?wlDemoPath=` 指定别的路径）。

### 关键文件索引（见设计文档附录 A）

- `web/x64-alpine/web/adapter.mjs`：syscall dispatch、sysSocket、sysConnect、sysSendmsg/sysRecvmsg、directMmap、socketpair、idleHook。
- `user/c6wl/wire.h` + `user/c6wl/c6wl.c`：wire 常量 + native compositor 语义 oracle。
- `tests/linux/wl_demo.c`：目标客户端。
- `web/x64-alpine/image/build-uya-image.mjs`：PROGRAMS[]、lift cmd。
- `web/x64-alpine/web/image-extra.mjs`：synthetic read-only VFS nodes。
- `web/x64-alpine/web/tty-layout.mjs`：SAB ring 布局。
- `tools/ci/run-node-suites.mjs`：SUITES[] 注册（`{ id, file }`）。

## 固件 git 现状（2026-12-13，x64lang 收口后）

第 10 行 `/usr/bin/git` 已用修好的 lifter 重新 lift 并换进容器：

| | 旧 | 新 |
|---|---|---|
| 模块 | 115,207,267 B / `32b3dacb…` | **110,870,549 B / `de1c9a2c…89f8`** |
| 容器 gz | 34,052,653 B / `393771cd…` | **33,822,260 B / `eb6c3a2f…`** |
| 解开 | 417,035,917 B / `8fcc6e65…` | **412,699,199 B / `ce9a560b…`** |

替换是外科式的：736 个文件条目 0 变，10 个模块行只有第 10 行变（用
`image-firmware.mjs` 解析两个容器逐行 diff 得到）。原因：`web/x64-alpine/image/rootfs`
不在仓库里（builder 用 docker 抽出），全量重建既不可复现也不更安全。

### 已关闭：`git status --porcelain`

之前记的"`git status --porcelain` 仍 trap，exit 132"**是陈旧文案**：
`check-firmware-git-chromium.mjs` 里那条是 `noteGap(...)` 无条件硬编码，从未真跑过该命令。
改成活断言后实测：

    ok - git status --porcelain works with the untracked scan ON
         (shell $?=0; guest [x4d] wait4 parent=1 child=19 status=0 exit=0;
          exec [x4d] exec pid=19 -> installed image /usr/bin/git (110870549 B module))

关掉它的是 x64lang `b5b035f`（合成 body 在跳转表的 case 标签处不再提前收尾）。

### 仍开：`git commit` 的 fork replay 发散

    [x4d] fork replay pid=8 diverged at 79: recorded nr 6, replayed nr 2
    -> x64lang: bad guest address ... width 0x8   (exit 134)

`git commit` fork 出的 auto-maintenance 子进程在 replay 时发散（真错位在 79 之前：
父进程记的是 lseek(6)，子进程做的是 open(2)）。**父进程的 commit 本身 exit 0，
objects/ref 都写对**，所以不影响功能，但它是固件 git 唯一剩下的缺口。

### 记录（不修）：裸 `uya-agent` 在装了 git 的固件上仍会 livelock

agent 启动时探测 `git -C / worktree list --porcelain`；在装上第 10 行（一百多 MB 的
git 模块）之后，这个探测会加载整个模块，`/tty` 预算被吃光。页面不会这样启动
（`AGENT_LAUNCH_ARGS` 带 `--no-worktree`），六条测试套件也已改成同样的 argv
（`15925362` + `dcd22817`）。但**直接手敲裸 `uya-agent` 仍会踩到**——属于 adapter 的
fork 调度，禁碰区，仅记录。

### 顺带修好的 CI 缺陷

`tools/ci/run-node-suites.mjs` 在某个套件挂住后会**永久挂死**（今天两次）：套件 fork 出的
`--serve` 子进程继承了 runner 的 stdout 管道写端，管道永远等不到 EOF。现在每个套件跑在
自己的进程组里（`detached`）、日志直接写 fd（不经管道）、超时 `kill(-pgid)` 整组杀。
实测 `--only single-file-boot --timeout-ms 1000` → 记 TIMEOUT 1.11 s、runner 正常收尾、无残留。
