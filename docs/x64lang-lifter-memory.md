# x64lang 自己的内存（D5 step 1 实测）

**一句话**：静态 busybox 全量直出的峰值 `VmHWM` 从 **646.6 MiB** 降到
**148.6 MiB**（**4.35×**），产物**逐字节不变**（sha256 `fb2f5fa3…`、
42,202,113 B）。根因不是"输出 42 MB 太大"，而是这套工具链的 `free()` 是**空
操作**：每条指令的解码缓冲、每个 body 的视图缓冲分配之后永不回收，峰值因此随
**指令数**线性增长（约 2.0–2.4 KiB/指令）。

补丁：`tools/x64lang/patches/d5-s1-memory.patch`（`-p1`，接在 S1 → S2 → S3 →
S4 → S4a → d5-s0 之后，+188/−31 行，只动 `src/x64/wasm/module.c6` 与
`src/x64/wasm/encode.c6`）。本节所有数字都是对 lifter `main` `51efc9f` 干净副本
按上述顺序打补丁、`PATH=/usr/bin:/bin sh build.sh` 之后的实测；基线是同一棵树
**不打**本补丁的构建。

## 1. 测法（先校准再相信）

`/usr/bin/time` 在环境里不存在；`getrusage(RUSAGE_CHILDREN)` 在 exec 之前会
把父进程页表算进 `ru_maxrss`，不可用。所以峰值一律用外部采样器读
`/proc/<pid>/status` 的 `VmHWM`：

- 采样器每轮重新打开 `status`（bash `exec 3<`，不 fork），每 64 个样本 `sleep
  0.001`，实测约 **15 µs/样本**，第一个样本紧跟 exec；
- **校准**：`node` 分配一块 200 MiB 的 buffer 并逐页触碰 → 读到 **250.2 MiB**
  （含 node 自身约 50 MiB 基线），与 2 ms 慢速版（249.9 MiB）一致，既没漏算也
  没重复算；
- **采样下限**：短于约 1 ms 的进程（`--version`、CLI 用法错误）读不到任何样本
  （`SAMPLES=0`），这两档只能报"低于下限"，两版构建同样如此。

一次重活一次跑：`timeout 900 systemd-run --user --scope --collect -p
MemoryMax=6G -p MemoryHigh=4G -p MemorySwapMax=0 -- <cmd>`（本轮最重 646.6 MiB，
`MemoryHigh=4G` 从未触达）。

## 2. 根因：这套运行时没有 `free()`

`build.sh` 用 c6c 编译，链接的是 c6c 自带的 freestanding 运行时
（`c6c/lib/rt.c6`，产物是静态可执行文件，`ldd` 报"不是动态可执行文件"，没有
libc）。它的分配器是一个 **brk bump allocator**：

```c
void *malloc(long n)          /* 对齐到 16，brk 不够就 +need+1MiB */
void *calloc(long n, long sz) /* malloc + 逐字节清零 */
void free(void *p)            /* (void)p;  —— 复用先不做 */
void *realloc(void *old, long n) /* malloc(n) + 拷 n 字节（新的长度，不是旧的） */
```

三条独立证据说明峰值就是"申请过、从未归还"的字节数：

1. `/proc/self/maps` 分类：全程增长**只**出现在 `[heap]`（`wm:reach` 时 224 MB →
   发射结束 601 MB），匿名映射与文件映射一个字节没变——不是 mmap 的碎片；
2. glibc 的 `MALLOC_MMAP_THRESHOLD_` / `MALLOC_TRIM_THRESHOLD_` /
   `MALLOC_ARENA_MAX` 对峰值**零影响**（662,072 KB → 662,072 KB），说明根本没走
   glibc 的分配器；
3. 读源码：上面那段 `lib/rt.c6:2357`–`2404`，`free` 是空函数。

**结论**：在这个运行时里，"每个 body 分配一块、用完 `free`"不是 O(1) 内存，而是
O(指令数) 的**永久**占用。降内存的唯一手段是**少申请 + 反复用同一块**。

## 3. 改前：钱到底花在哪

| 分配 | 单位成本 | 次数 | 静态 busybox 合计 |
|---|---|---:|---:|
| `wm_decode` 的 `Insn[size+1]` | `sizeof(Insn)`=152 B / 每个 guest 代码字节 | 每程序 **2 遍**（可达性走查一遍、发射一遍） | 897,342 × 152 × 2 = **272.8 MB** |
| `wm_views` 的 `WInsn[ninsn]` | `sizeof(WInsn)`=112 B / 每条指令 | 每个 body 一次 | 273,379 × 112 = **30.6 MB** |
| code 段缓冲成长 | `realloc` 拷**新容量**，翻倍 | 每个世代 | 容量之和 ≈ **134 MB**（含现行 67 MB cap） |
| 产物再拷一份 | 42.2 MB | 1 次（`wm_build_program` 的 `malloc`+`memcpy`） | **42.2 MB** |
| `x64.wasm.blocks` 每 body 数组 | `lab`/`b`/`bid`/`order`/`loop_end`/临时数组 | 每个 body（dispatcher 形态重发一次） | 实测计数 **13.1 MB** |
| `lift_plan` | 按函数/块，不按指令 | 1 次 | **26.2 MB** |

注意第二列：`Insn` 是按**字节**算的不是按指令——一条 1 字节指令也要占 152 B，
所以"2 遍解码"单独就吃掉 272.8 MB，是 646.6 MiB 里最大的一块。

## 4. 分阶段 profile（一次性埋点，已丢弃）

在**施工副本**里往 `run_direct()` / `wm_program_into()` 的关键点插
`MEMPROBE`（读 `/proc/self/statm` 打当前 RSS 到 stderr），同一命令
（`--argv busybox,--list --soft-mmu -o out.wasm`）跑改前/改后两棵树：

| 阶段 | 改前 RSS | 改后 RSS |
|---|---:|---:|
| CLI 起来 + ELF 映像（`main:start`） | 2.3 MB | 2.3 MB |
| `lift_plan` 完成（`main:plan`） | 26.2 MB | 26.2 MB |
| 计划跨进 `x64.wasm.module`（`main:crossed`） | 27.9 MB | 27.9 MB |
| 函数/块/重定位表建好（`wm:tables`） | 28.7 MB | 28.6 MB |
| **可达性走查结束**（`wm:reach`） | **199.5 MB** | **31.1 MB** |
| 发射 200 / 1000 / 2000 / 3800 个 body | 207.5 / 292.7 / 381.8 / 548.6 MB | 33.9 / 53.8 / 84.5 / 109.4 MB |
| 最后一个 body 发完（`wm:bodies-done`） | 554.8 MB | 110.6 MB |
| wrapper + x87/slot/resume 助手 + 窗口表 + data 段（`wm:data-done`） | 555.5 MB | 111.1 MB |
| `w_finish_module` 收口（`wm:finished`） | 621.1 MB | 152.4 MB |
| 产物拷一份交给 CLI（`wm:copied` / `main:built`） | 662.3 MB | 152.4 MB（不再拷） |

`wm:reach` 那一行最能说明问题：**一行代码都没发射**，光"每个函数解码一遍再
free"就占了 171 MB——因为 free 没发生。走查里还埋了两个常量：
`sizeof(Insn)`=152、`sizeof(WInsn)`=112、`sizeof(Operand)`=32、`sizeof(WOperand)`=24。

## 5. 改了什么（以及为什么是 O(最大 body)）

### 5.1 一份 decode + 一份 view 缓冲，全程序复用（`module.c6`）

`struct WScratch { Insn *insn; u64 cap_insn; WInsn *view; u64 cap_view; }` 是
`module.c6` 的**文件静态**变量，`wm_decode` / `wm_views` 都从它取；容量按最大
body 翻倍增长，之后的 body 全部复用。**没有任何东西在一个 body 收进 code 段之后
还需要它的解码**——这正是旧代码 `free(f->insn)` 想表达的不变量，现在由"缓冲是
共用的"来保证。

两个必须做对的细节：

1. **复用槽要清零**。`decode()` 只写它这条指令有的字段，其余（典型是
   `dst/src/aux.kind`）依赖 `calloc` 的零态 = `K_NONE`。所以每个槽在 `decode()`
   之前 `memset(ins, 0, sizeof(*ins))`，逐条还原 calloc 的状态，而不是整块清；
2. **`free(f->insn)` / `free(views)` 必须删掉**。在这里它们是空操作所以"没坏"，
   但对着真 libc 就是释放一块共用的缓冲，下一个 body 直接踩坏——补丁里把它们换
   成清指针 + 注释说明。

于是每 body 的常驻成本从"152 B × 本 body 字节数 + 112 B × 本 body 指令数"
降到 **0**（稳态），总量从 O(指令数) 变成 O(最大 body)：静态 busybox 的
`cap_insn`=8192（1.22 MB）+ `cap_view`=2048（0.22 MB）。

### 5.2 缓冲区成长不再"拷新容量"（`encode.c6`）

运行时 `realloc` 拷的是**新的长度**，所以每次 `vec_grow` 都把整块新容量写一遍
（页全部 fault in），旧的块还留着。补丁加了自己的 `w_vec_realloc`：
`malloc(cap)` + **只拷 `len` 字节**。这样一块的常驻成本就是它真正装过的字节，未用
的尾巴是纯地址空间。

倍率同时从 2 改成 4：翻倍会让 41.9 MB 的 code 段留下约 42 MB 死块，四倍只留约
14 MB（死块 = `L/(r-1)`）。这两处合起来把 code 段这条线的常驻从约 134 MB 压到
约 56 MB。

### 5.3 产物缓冲一次预留到位（`encode.c6`）

`w_finish_module` 先把每个 section 的成帧长度加总（`section_bytes()` +
`name_section_bytes()`），再 `vec_reserve` **一次**拿到精确容量，然后才写魔法头。
以前这个缓冲从 256 B 翻倍长到 42 MB，每个被取代的块都是死重量。

### 5.4 成品 buffer 直接交给调用者（`encode.c6` + `module.c6`）

新增 `WBytes w_take_out(WModule *m)`：把 `m->out` 的所有权交出去并把模块里的向量
清零（`w_module_free` 因此不会再碰它）。`wm_build_program` 不再
`malloc(42 MB) + memcpy`——那是峰值里唯一的"复制整件产物"项。

### 5.5 为什么不碰 `lower.c6`

`src/x64/wasm/lower.c6` 全文**没有一个 `malloc/calloc/realloc`**：它的状态全在
`WLower` 的定长数组和 `WModule` 的向量里。这次的问题不在降级层，所以本补丁一行
都没动它（另一个 worker 本轮拥有该文件，也不需要它）。

## 6. 四个尺度的前后数字

同一命令、同一采样器、同一台机器；"改前/改后"是两棵只差本补丁的树。

| 场景 | 指令数 | 改前 VmHWM | 改后 VmHWM | 倍数 | 墙钟 |
|---|---:|---:|---:|---:|---|
| 静态 busybox 全量发射（`--soft-mmu -o`） | 273,379 | 662,072 KB = **646.6 MiB** | 152,216 KB = **148.6 MiB** | **4.35×** | 20.7 s → 19.4 s |
| 静态 busybox `--survey --soft-mmu` | 273,986 | 555,344 KB = **542.3 MiB** | 110,812 KB = **108.2 MiB** | **5.01×** | 20.8 s → 19.2 s |
| 镜像动态对 `--survey --soft-mmu`（2 模块） | 80,257 | 173,500 KB = **169.4 MiB** | 39,124 KB = **38.2 MiB** | **4.43×** | 4.0 s → 3.4 s |
| 动态对拒绝（无 `--soft-mmu`，发射前退出） | — | 13,676 KB = 13.4 MiB | 13,804 KB = 13.5 MiB | 1.00×（本就不发射） | 2.9 s → 2.8 s |
| `--version` | — | 低于采样下限（1 ms） | 同 | — | — |
| CLI 用法错误（`--badflag`） | — | 低于采样下限 | 同 | — | — |

"每指令"的斜率因此不再成立：改前 646.6×1024/273,379 = **2.42 KiB/指令**、
`--survey` 542.3×1024/273,986 = **2.03 KiB/指令**（与
`docs/x64lang-wasm-backend.md` 记的 2.08、本文件改前的 2.12 一致）；改后
148.6×1024/273,379 = **0.56 KiB/指令**，而且这部分主要由**产物大小**（42 MB ×
2：code 段与成品缓冲）决定，不是指令数。

## 7. 仍然是 O(…) 的东西（诚实清单）

改后 148.6 MiB 的构成，按 §4 的阶段数据对账：

| 项 | 量级 | 复杂度 | 能不能再降 |
|---|---:|---|---|
| code 段缓冲（现存 41.9 MB + 成长死块 ~14 MB） | ~56 MB | **O(输出)** | 能：改成 chunk 链，`w_finish_module` 拼接时一次拷进精确预留的 `out`，可省 ~14 MB 死块，并让 `VmSize` 从 4× 过冲回到 1× |
| 成品缓冲（精确预留，§5.3） | 41.2 MB | **O(输出)** | 不能：产物本身这么大 |
| `lift_plan` | 26.2 MB | **O(函数 + 块)**，不是 O(指令) | 能（按需保留/按模块释放），但与本轮问题不同源 |
| `x64.wasm.blocks` 每 body 数组 | 13.1 MB（一次性计数器实测；能逐项对上的是 `lab` 1.45 MB、`b` 的 realloc 世代 ~4.0 MB、`bid/order/loop_end` 0.9 MB、临时数组 ~2.6 MB，剩下约 4 MB 落在"重发"上：1,167 个 dispatcher body 会先按结构化形态发一次、失败后按 dispatcher 再发一次，两轮的数组都留了下来） | **O(body 数 × 块数)** | 能：像 `WScratch` 一样在 `blocks.c6` 内部池化（注意 `wb_analyse` 的结果要活到发射完，只能池化 `wb_emit` 的 `lab/scratch` 与 `wb_free` 掉的那几块） |
| decode/view scratch | 1.44 MB | **O(最大 body)**，设计如此 | 不能（这是本轮的目标形态） |
| `xid`/`ent`（内点重入）等每 body 小数组 | <1 MB | O(body 数) | 可顺手池化 |
| ELF 映像 + 窗口表 + D5 位图 | ~3.5 MB | O(模块) | 不能（D5 位图本身就是 146 KB） |

也就是说：**改后已经不存在"按指令数增长"的项了**。剩下的是"产物大小 × 常数"和
"函数/块数 × 常数"，前者是任何"先建后写盘"的发射器都有的成本，后者是十几 MB 级
的收尾工作。

## 8. 验收

| 验收 | 命令 / 事实 |
|---|---|
| ① **产物逐字节不变（门禁）** | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` → **42,202,113 B**，sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`；改前/改后完全相同（改前用只打 S1..S5 的树复现，见 §6） |
| ② `--stats` 冻结契约 | `stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216 bytes=42202113 structured=2751 dispatcher=1165 reachable=3916 plan=3932 direct_functions=3916 direct_insns=273379 unsupported_insns=0` 逐字节相同；`coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`、`modules=1 relocs=0 copies=0 plts=0` 同样逐字节相同（本补丁没有加任何 stats 行） |
| ③ 单元测试 | `c6c -I src -test`：`wasm/module` **186**、`wasm/blocks` **13**、`wasm/lower` **4**、`wasm/encode` **4**，全部 0 failure（与 d5-s0 报告的 186/13/4/4 一致） |
| ④ 体积五联表 | `node tools/x64lang/wasm-size-report.mjs out.wasm`：raw **42,202,113**、code **41,893,222**、data **296,903**、elem 7,717、section 之和 = 文件长度 `ok`——与 `docs/x64lang-direct-d3-plan.md` §10.3 的表逐项相同。**gz 一项本机读 2,966,888，§10.3 记的是 2,953,936**：产物 sha 一致而 gz 差 12,952 B（0.4%），是这台机器的 Node zlib（v24.13.1，zlib 1.3.1）与记数时的实现差异，与本补丁无关（同一份字节用同一命令量两次，改前/改后都是 2,966,888） |
| ⑤ 端到端能跑 | `node tools/x64lang-parity.mjs run --elf /tmp/bb/busybox --args --list --backend direct`（`X64LANG_BIN` 指向被测构建）：harness 自己用 `--argv busybox,--list` 重出的 guest **42,278,617 B / sha256 `d1cbe5466394a550637c16b7c303f6377bc0295ba2a5dc1e9e8bfe2db4da9aa4`，改前/改后逐字节相同**，`rc=0`，输出 2,777 B 与 native `busybox --list` 逐字节一致（该 harness 把直出 guest 的 stdout 记在 `stderr` 通道上，改前同样如此，与本补丁无关） |
| ⑥ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` S1/S2/S3/S4/S4a/d5-s0/**d5-s1-memory** 全部干净，`diff -r src` 与施工树完全相同，`sh build.sh` 通过（21,997,682 B / 63,729 符号），用它重出的产物 sha/size/stats 与 §6 一致，峰值 152,216 KB |

| ⑦ 监控方独立复核（换采样器、换树） | 另写一个 2 ms `VmHWM` 采样器、在另建的 `/tmp/ch7`（`51efc9f` + S1 + S2 + S3 + S4 + **S4a** + d5-s0 + d5-s1-memory）上重测：静态全量 `661,888 KB → 152,280 KB`（**4.35×**）、静态 `--survey` `555,148 → 110,880 KB`（**5.01×**）、动态对 `172,312 → 38,524 KB`（**4.47×**）；两个构建的产物 sha 都是 `fb2f5fa3…` / 42,202,113 B，`--stats` 三行（含 `data_bytes=294227 dropped_code_bytes=840248 data_segments=264`）`diff` 为空 |

## 9. 下一步（按收益排序）

1. **code 段改 chunk 链**（~14 MB + `VmSize` 4× 过冲）：`put_section` 需要按块写
   而不是一次 `memcpy`，`prepend_count` 也要跟着改；产物不变，判据仍是 sha。
2. **`blocks.c6` 池化**（~13 MB）：本轮已经量出每项占比（§7），池化 `wb_emit` 的
   `lab/scratch` 与 `wb_free` 掉的那四块即可，注意别把 `wb_analyse` 的输出也池掉
   （要活到 body 发完）。
3. **真正的根修在运行时**：给 `c6c/lib/rt.c6` 一个能真正回收的 `free()`
   （size class 或块头字），那样"每 body 申请一次"重新变成合理写法，本补丁的
   手工复用也可以退役。那是 c6c 仓的事，不在这一轮范围（lifter 视为冻结）。
4. **`lift_plan` 的 26.2 MB**：它是按块存的，和指令数无关，等前两项做完再动。

反过来说：**不要**为了省内存去改"发射顺序/函数编号/表顺序"——本轮的验收前置条件
就是产物 sha 一个比特都不能动，任何会影响函数表或 elem 表顺序的改动都不在这个
方向里。
