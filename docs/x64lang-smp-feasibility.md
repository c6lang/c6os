# 真并行 vCPU 可行性侦察（x64 lift → wasm32 shared memory）

时间盒：一次几小时的侦察，目标是回答一个问题——被 lift 的 x64 guest 能不能
**真的**跑在多个宿主线程上（真 SMP），以及到底被什么挡住。这里只谈真并行；
单宿主线程上的协作式多 vCPU 是另一条线（sub-22，`/tmp/smp1`），不在本文范围。

所有探针与产物在 `/tmp/smp-par/`，仓库里只加了这一个文档。

---

## 0. 结论摘要

| 问题 | 结论 |
| --- | --- |
| 工具链能不能产出 shared-memory 模块 | 能。真实 199 MB lifted IR 用 `-matomics -mbulk-memory --shared-memory --import-memory --max-memory` 重链，19.3 MB / 194 s，零改动通过 |
| 两个宿主线程能不能线性加速 | 能。同一模块 + 同一 SAB 内存，2/4/8 线程 = **2.02x / 4.10x / 8.17x**（与私有内存的 2.05x/4.12x/7.63x 相同） |
| 真 guest 能不能两个 worker 共享同一块内存实例化 | 能。重链后的 19.3 MB 模块在 2 个 worker 里导入同一个 `WebAssembly.Memory({shared:true})`，各自实例化成功 |
| `memory.grow`（软 MMU 的扩内存路径） | 共享内存可以 grow；并发 grow 被引擎串行化、都成功、总量相加；但**旧视图不会 detach**，长度停在旧值 |
| 真正的拦路石 | 不是 wasm/工具链，是**内核与宿主桥的状态模型**：全部是单份可变全局（`currentProc`、`g_current`、fd 表、bump arena、`port_atomic_cas` 是假 CAS） |

**判定：(b)** —— 真 SMP 可行，但必须先完成一组具体改动；改动不大但要按顺序。
理由与清单见 §6。

---

## 1. 原型：2 vCPU / 2 宿主线程 / 1 块共享线性内存

### 1.1 工具链合法性

```
clang --target=wasm32 -O1 -matomics -mbulk-memory -nostdlib -Wl,--no-entry \
      -Wl,--import-memory -Wl,--shared-memory -Wl,--max-memory=67108864 \
      -Wl,--export-memory spin.c -o spin-shared.wasm
```

- `--shared-memory` **要求** `-matomics`（`wasm-ld` 直接报错），顺带要求
  `-mbulk-memory`；`--max-memory` 必填（共享内存必须有上界）。
- `-matomics` 不改变普通 load/store 的 codegen：`volatile` 访问仍是普通
  `i64.store`/`i64.load`（`wasm-opt --print` 对比 shared/private 两个产物，函数体
  逐字节相同）。只有 `__atomic_*` 与 `wasm-ld` 的 feature 段会变。
- 因此“lift 出来的普通访问”和“lift 把 `lock` 前缀 lowering 成 `atomicrmw`”
  这两类访问可以共存，不需要改 lift 的后端。

### 1.2 真产物验证（不是玩具模块）

对 `/tmp/x64lang-strip2/bb-merged.ll`（199 MB，lifted busybox）用
`tools/x64lang/build-guest-fast.sh` 的**打了补丁的副本**
（`/tmp/smp-par/bgf-shared.sh`，改动仅三处：`DEFS` 加
`-matomics -mbulk-memory`，IR 与 split 分片的 `clang -c` 也加同样 feature，
链接行加 `-Wl,--shared-memory -Wl,--import-memory
-Wl,--max-memory=536870912 -Wl,--initial-memory=67108864`）：

```
[fast] compile x64_runtime.c  0.4s     4.7MB
[fast] compile x64_mmu.c      0.9s     189.2KB
[fast] opt -module-summary   21.7s     56.4MB
[fast] compile parts (jobs=6) 150.6s   51.2MB
[fast] link (wasm-ld)         0.1s     bb-shared.wasm  19.3MB
[fast] TOTAL                194.1s
```

产物 `bb-shared.wasm` 的 memory 变成 `(import "env" "memory" (memory 1024 8192 shared))`，
在 2 个 Node worker 里导入**同一个** `WebAssembly.Memory({initial:1024,
maximum:8192, shared:true})`，各自 `instantiate` 成功
（`/tmp/smp-par/wi2.mjs`）。也就是说：**不需要改 lifter，也不需要改
`x64_runtime.c`/`x64_mmu.c` 的源码**就能把 guest 搬到共享内存上——这是一个
编译/链接开关问题。

### 1.3 并行加速比（关键数字）

探针 `/tmp/smp-par/bench4.mjs` + `w5.mjs`：同一模块、同一块 SAB 内存，
每个 worker 在共享内存的不同偏移上跑同一个 lifted 风格的循环（`spin_cpu`，
每轮 `s = s*1664525 + 1013904223`），**先 `f(base,2000)` × 200 预热**
（见 §4 的 Liftoff 陷阱），再量一次大循环。总量固定 8×10⁸ 次迭代：

| 线程数 | 1 | 2 | 4 | 8 |
| --- | --- | --- | --- | --- |
| shared memory wall (ms) | 1190.6 | 590.5 | 289.5 | 145.8 |
| 加速比 | 1.00 | **2.02** | **4.10** | **8.17** |
| private memory wall (ms) | 1192.1 | 581.5 | 290.0 | 151.8 |
| 加速比 | 1.01 | **2.05** | **4.12** | **7.63** |

进程级对照（`taskset` 绑核、两个独立 node 进程各跑 1×10⁸）：单进程 333 ms，
两进程 358/365 ms（cpu0+cpu22）与 332/332 ms（cpu0+cpu1）——宿主本身线性可扩展，
所以上表是真实的 wasm 并行，不是测量假象。

> **测量陷阱（值得写进以后的 perf 规范）**：不预热时 1 线程 8×10⁸ 次只要
> ~330 ms/10⁸，两线程却各要 ~770 ms/10⁸，看起来像“共享内存把并行吃掉了
> （0.8x）”。真因是 V8 的 tier-up：首次调用跑 Liftoff（约 3.3 ns/iter），
> 热起来之后 TurboFan 约 1.5 ns/iter，不同 run 落在不同 tier 上。预热后
> shared 与 private 完全一致。**任何 vCPU 并行度测量都必须先预热。**

---

## 2. 内存模型：合法但不原子

wasm 的普通 load/store 在共享内存上合法，但**不是原子操作**，wasm 也不给
普通访问任何顺序保证（没有 x86 的 TSO）。实测（`/tmp/smp-par/race.mjs`）：

| 实验 | 结果 |
| --- | --- |
| 2 线程各 20 万次 `*p = *p + 1`（普通读改写） | 期望 400000，实得 **235027**（≈41% 更新丢失） |
| 同上换成 `__atomic_fetch_add`（`i32.atomic.rmw.add`） | 400000，精确 |
| 写方用**两条**普通 32-bit store 写一个 64-bit 记录，读方判 `hi == ~lo` | 4×10⁶ 次读里 **60473 次读到撕裂的中间态** |
| 单条对齐 `i64.store` / `i64.load`（同一 cell） | 4×10⁶ 次读 **0 次撕裂**（x86-64 上对齐 8 字节 store 是硬件原子的；**不是** wasm 规范保证，换 ARM 宿主就不成立） |
| `seq_cst` 原子 flag + 普通数据（release/acquire 语义） | 读方 0 次读到旧值（`rc=0`），消息传递型同步可用 |
| 原子操作落在非对齐地址 | V8 trap：`operation does not support unaligned accesses`（规范要求；普通访问非对齐**不** trap） |

### 2.1 对 (a)「数据竞争自由 + 正确屏障的 pthreads」意味着什么

- 只要**所有跨 vCPU 通信**都走原子（`atomicrmw`/`atomic.load/store`）+ 屏障，
  语义是能对上的：wasm 只有 seq_cst 原子，比 x86 只强不弱。
- 但 guest 是 **x86 二进制**，它的“数据竞争自由”是按 x86 TSO 写的：seqlock、
  RCU、无锁队列、`volatile` 自旋标志**依赖普通访问的顺序**。wasm 共享内存
  不提供任何顺序，Liftoff/TurboFan 在 x86 宿主上目前不重排普通访问，但这是
  “实现上恰好如此”，不是契约。**真正的 pthread 程序能跑，x86 味道的无锁代码
  只能算“大概率能跑”。**
- 对齐 ≥8 字节的单条访问在 x86-64 宿主上仍是原子的（0 撕裂），所以
  “用 64-bit 普通读写当原子”这类 x86 习惯在**当前宿主**上不炸；换宿主
  （ARM/Chromium on Apple Silicon）就炸。这一点必须写进风险表。

### 2.2 对 (b)「运行时自己的结构」意味着什么

guest 模块的 `.data`/`.bss` 现在在**共享**线性内存里，于是 `x64_runtime.c` /
`x64_mmu.c` 的所有 `static` 都成了跨 vCPU 共享的可变全局。实测数量：

- `wasm/x64_mmu.c`：`g_brk`、`g_brk_hi`、`g_mem_end`（bump 分配器与内存上界），
  `mmu_alloc()`（`wasm/x64_mmu.c:413` 起）、`mmu_mem_reserve()`
  （`wasm/x64_mmu.c:368-392`）全是**无锁读改写**。
- `wasm/x64_runtime.c`：`g_mod_ref/g_mod_global/g_mod_ref_ready`
  （`wasm/x64_runtime.c:1565-1568`）、`g_trap*`（`:1980-1982`）、
  `g_mmap_*`（`:2375-2394`）、`g_break*`（`:2333-2339`）等，共 220 处 static。
  其中一部分已经是 **per-slot 数组**（`*_by_slot[X64_PROC_SLOTS]`），说明
  “按进程分开”这件事在 runtime 里已经有过一轮，physically 只差把 slot 号
  变成 per-CPU/thread-local。

结论：`mmu_alloc` 的 bump 指针必须换成 CAS 预留（或 per-vCPU frame pool），
否则两个 vCPU 会拿到**同一批物理页帧**——这是静默内存破坏，不是崩溃，最难查。
`g_mem_end` 可以保留共享（它只是“我已经 grow 到哪”的缓存，最坏是多 grow 一次）。

---

## 3. `memory.grow`：允许，但有两个坑

实测（`/tmp/smp-par/race.mjs` 的 6/7/8 项与 `growview.mjs`）：

| 场景 | 结果 |
| --- | --- |
| 单线程 `grow(8)`，初始 16 页 | `old=16`，`size=24`，`memory.buffer` 变 1.5 MiB |
| 两个线程同时各 `grow(8)` | 都成功：`old=24` 与 `old=32`，最终 **40 页**（= 初始 + 16，相加），说明引擎内部把 grow 串行化了 |
| `grow(100000)` 超过 `--max-memory` | 返回 `-1`，内存不变 |
| 另一个 worker grow 后，本 worker 早先缓存的 `new Uint8Array(mem.buffer)` | **不 detach**，`byteLength` 停在旧的 1048576；`mem.buffer.byteLength` 才更新到 24 页 |

对软 MMU 的含义：

1. `mmu_mem_reserve()` 每次重算 `memory_size(0)`，所以并发 grow **不会**丢页；
   最坏情况是两边都多要 8 页（浪费，不安全问题）。这把 `memory.grow`
   变成了一个可用的“预留一块页”的原语。
2. 但 `mmu_alloc` 的 `g_brk` 仍然要 CAS（`memory.grow` 之后把它推进到新上界，
   这段“grow + 更新 g_brk/g_mem_end”必须是同一个临界区，否则一个线程会把
   另一个线程刚 grow 出来的空间当成已分配）。
3. **共享内存必须有 `--max-memory`**，所以 guest 的“物理内存上限”从
   “随便 grow”变成编译期常量。当前 shell guest 的 MMU 步进是 512 KiB、
   guest 页 4 KiB，`--max-memory=512 MiB` 对 busybox 足够，但要在构建脚本里
   定一个明确值（§6 第 1 步）。
4. **旧视图不 detach** 是个宿主侧陷阱：`adapter.mjs:1554-1555`
   （`guestBytes()`/`guestSize()` 每次从 `mem.buffer` 新建视图）这种方式是安全的；
   任何缓存 `Uint8Array/DataView` 的地方（例如 `adapter.mjs:2410` 的
   `gdv()`、net-bridge）在别的 vCPU grow 之后会静默截断，必须改成每次取
   `mem.buffer` 或 grow 后广播失效。

---

## 4. 每个实例的开销

### 4.1 同一 isolate 内多实例（`/tmp/smp-par/inst.mjs`，10.5 MB guest）

| 实例数 | instantiate (ms) | 首次调用 (ms) | 1000 次热调用 (ms) | 累计 RSS 增量 (MB) |
| --- | --- | --- | --- | --- |
| 1 | 0.9 | 0.0658 | 0.45 | +4.7 |
| 2 | 1.3 | 0.0033 | 0.04 | +5.4 |
| 3 | 1.0 | 0.0015 | 0.04 | +6.1 |
| 4 | 2.2 | 0.0015 | 0.04 | +7.5 |

首调用延迟从 65.8 µs 掉到 1.5 µs：**同一 isolate 内多个实例共享已编译的函数体**
（V8 的 NativeModule 缓存），第 2 个实例之后基本不付编译成本；每个额外实例的
常驻增量约 **0.7–1.4 MB**（只是数据段 + exports 表）。
换句话说：协作式 N vCPU（同一 isolate 多实例）在内存上几乎免费。

### 4.2 跨 worker / 跨 isolate（真并行的必然形态）

每个 worker 是独立 isolate，`WebAssembly.Module` 不能共享，编译成本 ×N：

| worker 数 | 总 wall (ms) | 每 worker compile (ms) | instantiate (ms) | 首次调用 (ms) |
| --- | --- | --- | --- | --- |
| 1 | 89.8 | 24.7 | 0.9 | 0.064 |
| 2 | 118.3 | 51.0 / 40.8 | 0.9 | 0.076 / 0.040 |
| 4 | 177.7 | 57–102 | 0.9 | 0.035–0.070 |

10.5 MB guest 冷编译 ~25 ms、串行 4 个 178 ms（并发编译彼此抢核，单看每个变慢）。
重链后的 19.3 MB `bb-shared.wasm` 在两个 worker 里各 87–106 ms 完成
compile+instantiate。**真 SMP 的启动成本是 N × ~25–100 ms 一次性**，
对页面可接受（可以只在 N>1 时付）。

---

## 5. 内核与宿主桥：具体缺什么

先把现状钉住（都是本仓库当前代码）：

- **guest** 由 `adapter.mjs` 在一个 worker 里跑：`web/x64-alpine/web/worker.js`
  的注释就写着“The worker thread is synchronous inside `_start`”。
- **内核**是**另一个独立实例**，有自己的 2 MiB 线性内存：
  `adapter.mjs:1526` `this.kernel = new WebAssembly.Instance(this.c6osModule, {env})`；
  `Makefile:4654-4655` `WASM_CLANGFLAGS ... -Wl,--initial-memory=2097152`。
- **“当前进程”是单份可变全局**，两边各一份：宿主 `adapter.mjs:509`
  `this.currentProc`（以及 `:4192-4193` 在嵌套执行时临时换
  `_guestMemRef.mem`）；内核 `wasm_proc_select(slot)`
  （`abi/wasm-linux/wasm_syscall.c6:345`，全局注释见 `:186`）。
- **调度器是单份全局**：`port/wasm/c6os_wasm.c6:26-34`，`g_current`/`g_states[]`，
  没有抢占、没有每核 runqueue。
- **spinlock 是假的**：`port/wasm/port_wasm.c6:72-79` 的 `port_atomic_cas`
  是 `old = *p; if (old == expect) *p = want;` —— 普通读改写。
  `kernel/task.c6:64-72`（`os_obj_lock`）与 `kernel/log.c6:36` 都靠它；
  单线程下永远成功，双线程下互斥直接失效。
- **内核内存分配器**：`abi/wasm-linux/wasm_syscall.c6` 的 bump arena
  （`WASM_ARENA_BASE` 起，`c6_wasm_mem_grow` 从
  `abi/wasm-linux/wasm_mem.ll` 来），无锁、只增不减。
- `port_core_id()` 在 wasm port 里恒返回 0（`port/wasm/port_wasm.c6:26-28`），
  所以“每核数组”即使存在也只是 1 号槽。
- 内核里**已经有每核形状**的数组（`kernel/task.c6:16-62`：
  `g_cur_arr[C6OS_MAX_CORES]`、`g_ready_bits[]`、`g_sched_lock[]`），
  `C6OS_MAX_CORES` 默认 2（`include/c6os/config.h:5-6`）。但页面用的内核
  （`WASM_LOAD_SRCS`，`Makefile:4767`：`kernel/tick.c6` + `port/wasm/*` +
  `abi/wasm-linux/*`）**不含** `kernel/task.c6`，所以这套每核机器现在没被链接。

### 5.1 需要的改动（按依赖顺序）

| # | 改动 | 位置（锚点） | 量级 |
| --- | --- | --- | --- |
| 1 | guest 构建加共享内存开关：`-matomics -mbulk-memory`、`--shared-memory --import-memory --max-memory=N`，并把 `--max-memory` 写进构建脚本的显式参数 | `tools/x64lang/build-guest-fast.sh:128`（DEFS）、`:267`/`:312`（`clang -c`）、`:336-338`（link） | ~20 行，已在 `/tmp/smp-par/bgf-shared.sh` 验过 |
| 2 | 所有 guest 实例导入**同一块** `shared` 内存；`adapter.mjs` 不再自造 `WebAssembly.Memory` 而是收一个 | `adapter.mjs:3346-3348`、`:3356`；`web/x64-alpine/web/worker.js` 的实例化段 | 小（接口变更） |
| 3 | `mmu_alloc`：`g_brk` CAS 预留 + grow 与 `g_brk`/`g_mem_end` 同临界区；`mmu_mem_reserve` 失败重试一次 | `wasm/x64_mmu.c:368-392`、`:413+`（lifter 仓库 `/tmp/sig-verify/base/x64lang/wasm/`） | 中，需自测（对拍 `x64_mmu_stat`） |
| 4 | runtime 的 per-slot 数组按 vCPU 分开：`*_by_slot[slot]` 的 slot 来源改成“当前 vCPU”而非“当前进程” | `wasm/x64_runtime.c:1565-1568,1980-1982,2333-2339,2375-2394` | 中 |
| 5 | 真 CAS / 真原子：`port_atomic_cas` 改成 `i32.atomic.rmw.cmpxchg`，用**手写 IR** 提供（c6 没有 `__atomic_*` builtin，先例是 `abi/wasm-linux/wasm_mem.ll`）；顺带提供 `atomic.load/store`、`memory.atomic.wait/notify`（futex） | `port/wasm/port_wasm.c6:72-79`；新增 `abi/wasm-linux/wasm_atomic.ll`；`Makefile:4695-4697`、`:4775-4777` | 中，但模式现成 |
| 6 | 内核模块也搬到共享内存 + 一把 BKL：`--shared-memory --import-memory`，`lx_syscall_wasm` 入口 `lock` / 返回 `unlock`；内核 arena bump 走 CAS | `Makefile:4654-4655`；`abi/wasm-linux/wasm_syscall.c6`（`wasm_arena_alloc`、`lx_syscall_wasm` 入口） | 中大；BKL 是刻意选择（见 §6） |
| 7 | “当前 proc slot” per vCPU：内核侧不再靠宿主 `wasm_proc_select()` 写全局，而是每次调用把 slot 当**显式参数**传进来（或改成 `g_cur_slot[core]`，`core` 来自 vCPU id 传入） | `abi/wasm-linux/wasm_syscall.c6:186,345`；`adapter.mjs:3464-3465` | 中，接口面广（每个 syscall 都要带） |
| 8 | 宿主桥 per-vCPU：每个 vCPU = 一个 worker = 一份 adapter 实例（JS 堆不可跨 worker 共享，**没有“让现有 adapter 变可重入”这条路**）；`currentProc`/`fd 表`/`fs`/socket 名表全部随之为每 vCPU 副本 | `adapter.mjs:490-509`（processes / nextPid / freeKernelSlots / currentProc）、`:1526` | 大：这是主要成本 |
| 9 | 跨 vCPU 共享的真资源收敛到 broker：VFS 镜像 + tty + net 已经分别有 worker/SAB（`web/x64-alpine/web/vfs.mjs`、`tty-host.mjs`、`net-bridge.mjs`、`net-worker.bundle.js`），可以复用；但 **fd 表/进程表的权威副本**要么进 SAB、要么做成同步 RPC（`Atomics.wait` 等侍者），否则 N 份副本会漂移 | `adapter.mjs:490-509`；`web/x64-alpine/web/worker.js`（启动/serve 循环） | 大，且决定 syscall 成本 |
| 10 | 阻塞式 syscall 变成“放 BKL + futex 等”：不能让一个 vCPU 拿着 BKL 睡眠，否则另一个 vCPU 永远进不来 | `abi/wasm-linux/wasm_syscall.c6` 的 read/poll/wait4 路径；`adapter.mjs:1400-1420`（pty 阻塞读那段） | 中；最影响行为，要逐个 syscall 审 |
| 11 | IPI / 抢占：wasm 没有定时中断，**真并行下不需要**——spinlock 的自旋者占着一条宿主线程，被等的人跑在另一条上，前进性由 OS 调度器保证（这正是真并行比协作式多 vCPU 强的点）；需要的是“不能自旋等一个永远不跑的 vCPU”，即所有等待点改成 §10 的 futex | — | 不需要额外机制 |
| 12 | 每核 id：`port_core_id()` 要真返回 vCPU 号（从导出的 `c6os_init(cpu_id)` 传进来），`C6OS_MAX_CORES` 提到 N | `port/wasm/port_wasm.c6:26-28`；`include/c6os/config.h:5-6` | 小 |

### 5.2 `adapter.mjs` 能不能“变可重入”？

不能，也没必要。两个 vCPU 是两个 worker = 两个 isolate = 两个 JS 堆，
对象根本不能共享；所以“可重入”这个问法只在**同一线程多 vCPU（协作式）**下成立，
而那条线是 sub-22 的范围。真并行下必须走“每 vCPU 一份 adapter + 共享资源进
SAB/broker”，也就是上表 #8/#9，代价是 syscall 从“进程内函数调用”变成
“跨线程同步 RPC（或共享内存表操作）”。

---

## 6. 判定

**(b) 可行，但要按清单改；不是 (a) 也不该判 (c)。**

支持 (b) 而不支持 (c)「wasm32 单内存做不到」的证据：

1. 19.3 MB 的真实 lifted guest 用 `--shared-memory --import-memory` 重链、在
   两个 worker 里导入同一块 SAB 内存实例化成功（§1.2）。
2. 真实 lifted 风格的负载在 shared memory 上 2/4/8 线程线性加速
   （2.02/4.10/8.17x，§1.3），与私有内存无差别。
3. `memory.grow` 在共享内存上可用且并发 grow 被引擎串行化（§3），软 MMU
   的扩内存路径不需要重设计，只需要一个 CAS。
4. 阻碍全部在**内核/宿主桥的状态模型**（§5），都是“把单份可变全局拆成
   每 vCPU + 关键路径加锁”这一类工程工作，没有一条是架构上做不到。

判 (b) 而不判 (a) 的理由：仅“能并行跑循环”离“能跑 busybox shell”还差
§5 的 #3–#11，其中 #8/#9（adapter 每 vCPU 化 + 权威表收敛）是真正的大头，
不能一次做完。

### 6.1 决策规则（给后续排期用）

- 如果目标只是**提速单个计算密集 guest 进程**（无 fork/无共享 fd）：走
  §5 #1–#4 + #12，**1–2 天**能出一个能跑的双 vCPU 原型（两个独立 worker、
  各自一份 adapter，共享一块 SAB 内存，MMU 加锁）。
- 如果目标是**同一条 shell 会话里多进程真正并行**（管道两端同时跑、后台
  job 不拖慢前台）：必须做 #5–#10，**1–2 周**，且要接受 BKL 串行化
  syscall；这在 I/O 密集 applet（`cat`/`tar`/`grep`）上会把并行收益吃掉一部分，
  需要先量一次 syscall 密度再决定值不值。
- 如果只是想让“看起来像多核”（`nproc`、`top` 多核显示、后台任务不卡）：
  协作式多 vCPU（sub-22）更便宜，且没有 §2.1 的 x86-TSO 风险——**但**它必须
  拦截 guest 的 spinlock，否则自旋者永不 yield = 死锁。真并行天然没这个问题。

### 6.2 若走 (b)，前三步

1. **把共享内存变成既定事实**：在 `tools/x64lang/build-guest-fast.sh` 加
   `--shared-memory` 开关（默认关），用它重链 `busybox-sh-uya.wasm`，在
   `web/x64-alpine/tests/` 加一个 node 用例：两个 worker 导入同一块 SAB、
   各自 `x64_runtime_abi()`/`x64_mmu_init()` 都成功。产物与本次的
   `/tmp/smp-par/bb-shared.wasm` 对齐即可。
2. **给软 MMU 加锁**：`x64_mmu.c` 的 `mmu_alloc`/`mmu_mem_reserve` 用
   `atomicrmw` CAS 预留（c6 侧先加 `wasm_atomic.ll` 风格的 helper）。
   验收：两个 worker 各跑 10⁵ 次 `x64_mmu_map`，`x64_mmu_frame_addr` 不重叠、
   `x64_mmu_stat` 计数相加等于总量。
3. **真 CAS**：`port/wasm/port_wasm.c6:72` 换成 `i32.atomic.rmw.cmpxchg`
   （新增 `abi/wasm-linux/wasm_atomic.ll`，`Makefile` 的 `WASM_LLS` /
   `WASM_LOAD_LLS` 各加一行），并加一个 node 用例：两个实例/两个 worker
   对共享计数器做 10⁶ 次 `os_obj_lock`/`unlock` 区段，期望严格递增。

---

## 7. 这次没能覆盖的

- **Chromium**：全部实测在 Node 24.13.1（V8 同源）。`--shared-memory` 需要
  COOP/COEP，页面用的是 `web/coi-serviceworker.js`，理论上满足，但没在浏览器里
  跑过；`Atomics.wait` 在主线程被禁，只能在 worker 里用——本方案本来就在 worker。
- **真 guest 的双 vCPU 端到端**：需要 §5 #6–#10，本次没做（会超出时间盒）。
  所以“共享内存上的 busybox shell”仍是推断，不是实测。
- **tier-up 对 syscall 密集负载**：预热后单次调用 1.5 ns/iter 是循环负载；
  syscall 进出的 tier 行为没量。
- **futex（`memory.atomic.wait/notify`）在 worker 里的行为**没测（Node 支持，
  但需要 max 时间片与唤醒语义的实测）。
- **guest 自己的 spinlock**（busybox/musl 里 pthread mutex 的 fast path）在
  真 vCPU 上的行为没测，只测了“普通 RMW 会丢更新”这个前提。
- **旧视图不 detach** 在 Chromium 里是否一致没验证（Node 里明确不 detach）。
