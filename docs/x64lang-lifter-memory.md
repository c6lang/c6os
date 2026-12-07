# x64lang 自己的内存（D5 step 1 实测）

**一句话**：静态 busybox 全量直出的峰值 `VmHWM` 从 **646.6 MiB** 降到
**148.6 MiB**（**4.35×**），产物**逐字节不变**（sha256 `fb2f5fa3…`、
42,202,113 B）。根因不是"输出 42 MB 太大"，而是这套工具链的 `free()` 是**空
操作**：每条指令的解码缓冲、每个 body 的视图缓冲分配之后永不回收，峰值因此随
**指令数**线性增长（约 2.0–2.4 KiB/指令）。

> **S5f 之后**（`wl_push` 修好，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.9）：同一条命令的静态
> 产物仍是 **42,202,113 B**，sha256 变成
> **`7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e`**（5 行 `--stats` 与
> guest `busybox --list` 的 2,777 B 输出**逐字节不变**）。本文其余每一处 `fb2f5fa3…` 都是
> D5/D3 各切片落地**当时**的门禁值，保留不改——它们各自"改前/改后相同"的结论仍然成立，
> 只是"当前这条链的静态产物 sha"已经不是那个值了。
> **S5g 之后**（`cmovcc` 的写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10）：静态产物
> **42,203,967 B**（比 S5f 多 1,854 B），sha256
> **`45e9b643f42c32ec3dc87165d4ca6fca39e2085fe4216077de4638de71560f17`**。这是本系列里
> 第一个会让大小也动一片：`cmovcc` 现在两条腿都写目标，每站多 `else` + `local.get` 共
> 3 B；5 行 `--stats` 仍 5 行、只有 `bytes=` 跟着走，guest `busybox --list` 仍 2,777 B
> 逐字节不变、exit 0。本文下面各表里写成 `7a6530ed…` 的地方都按此再向前一格。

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
| ① **产物逐字节不变（门禁）** | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` → **42,202,113 B**，sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`；改前/改后完全相同（改前用只打 S1..S5 的树复现，见 §6）。**S5f 之后**这条命令的 sha 是 `7a6530ed…`（大小、5 行 `--stats`、`--list` 输出都不变）——`wl_push` 把 rsp 计算挪到读源之后，见 `docs/x64lang-s5-tcb-argv-plan.md` §6.1.9；本行保留该切片当时的值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| ② `--stats` 冻结契约 | `stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216 bytes=42202113 structured=2751 dispatcher=1165 reachable=3916 plan=3932 direct_functions=3916 direct_insns=273379 unsupported_insns=0` 逐字节相同；`coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`、`stats backend=direct modules=1 relocs=0 copies=0 plts=0` 同样逐字节相同（本补丁没有加任何 stats 行） |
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

## 10. 切片二：code 段改 chunk 链

**一句话**：静态 busybox 全量直出的峰值 `VmHWM` 从 **152,280 KB** 降到
**130,504 KB**（**−21.3 MiB**，−14.0%），`VmSize` 从 **213,668 KB** 降到
**172,684 KB**（**−40.0 MiB**，−19.2%），产物**逐字节不变**（sha256
`fb2f5fa3…`、42,202,113 B）。省下来的不是"输出变小"——输出一个字节没少——而是
上一轮 §7 第一行点名的那两笔：code 段成长留下的**死块**（21.3 MiB，既占 RSS 也
占地址空间）和最后一块 cap 的**未用尾巴**（24.0 MiB，只占地址空间）。

补丁：`tools/x64lang/patches/d5-s2-code-chunks.patch`（`-p1`，接在 S1 → S2 → S3 →
S4 → S4a → d5-s0 → d5-s1 之后，**+154/−8** 行，只动 `src/x64/wasm/encode.c6`）。
本节数字都是同一台机器、同一采样器、只差这一个补丁的两棵树。

### 10.1 为什么非改不可

`d5-s1` 之后 code 段仍然是一个 `WVec`：`vec_grow` 按 4 倍翻，`w_vec_realloc`
只拷 `len` 字节，所以**每个被取代的块都留在堆里、而且整块驻留**。静态 busybox 的
code 段活字节约 41.89 MB，容量序列是 256 B → 1 KiB → … → 16 MiB → **64 MiB**
（保证容量 ≥ 41.89 MB 的最小 4 次幂）：

| 项 | 字节 | 记账 |
|---|---:|---|
| 活的 payload（count uleb + 每个 body 的 size + body） | 41,893,217 | 必需 |
| 被取代的块（256 B … 16 MiB，每块当时都写满） | 22,369,536 = **21.3 MiB** | 死，**占 RSS** |
| 最后一块 64 MiB 的未写尾巴 | 25,215,647 = **24.0 MiB** | 只占 `VmSize` |
| 合计地址空间 | 89,478,400 = **85.3 MiB** | 约为 payload 的 2 倍 |

也就是说：**code 段这点字要两份地址空间、其中 21.3 MiB 是真驻留**。这不是
"输出 42 MB 太大"，是"一次连续缓冲 + 4 倍成长 + 没有 free"的合成后果。

上一轮（§5.2 与 §7）把死块估成 **~14 MB**（按 `L/(r-1)` 的连续近似），实测是
**21.3 MiB**：容量序列从 256 B 起步，被取代的 9 块之和（22,369,536 B）比 `L/3` 大，所以那条
公式会低估约 7 MB；从这一节起以实测为准。

**监控方独立复核**（另建 `/tmp/ch8`：`51efc9f` + S1 + S2 + S3 + S4 + S4a + d5-s0 +
d5-s1 + **d5-s2-code-chunks**，八张补丁全 `-p1` 干净、`sh build.sh` 通过）：用另一个
2 ms `VmHWM` 采样器测得静态全量 **152,280 → 130,512 KB**（−21.3 MiB，与本节一致）、
静态 `--survey` **110,880 → 89,116 KB**（−21.3 MiB）、动态对（镜像自带的
`/tmp/dynroot/bin/busybox` + `libc`）**39,576 → 33,020 KB**（−6.4 MiB）；产物仍是
42,202,113 B / sha256 `fb2f5fa3…`，两棵树的 5 行 `x64lang: stats …` `diff` 为空。

### 10.2 链的形状（`encode.c6`）

```c
enum WChunkLimit { W_CODE_CHUNK = 1u << 22 };   /* 4 MiB */
struct WChunk { struct WChunk *next; u8 *p; u64 len; u64 cap; };
struct WChain { struct WChunk *head, *tail; u64 len; u32 count; };
struct WModule { …; WChain code; … };            /* 原来的 WVec code */
```

- **写入**：`w_end_body` 不再 `vec_insert_uleb(&m->code, m->code.len, n)` +
  `vec_bytes`，而是 `chain_uleb(&m->code, n)` + `chain_bytes(&m->code, body, n)`。
  `chain_bytes` 只往最后一个 chunk 的未写尾巴里写；尾巴满了就 `chain_more`
  再 malloc 一块（单条 body 超过一块时，这一块就地按 body 大小分配，所以一条
  body 永远是一次 memcpy）。**成长 = 一次 malloc + 零拷贝**，旧块不再产生。
- **拼接**：`prepend_count` 的语义对链换成 `chain_count`：**不物理前插**
  （那会把 41.89 MB 整体 memmove 一次，正是要消灭的动作），只把 count 记进
  `c->count`；`put_code_section` 按 `id | uleb(payload) | uleb(count) | chunk…`
  直接写进 `out`，`chain_section_bytes` 把同一个数字喂给 `w_finish_module`
  的一次性精确预留，所以拼接期间 `out` 不可能再 grow。产出的字节与旧的
  `put_section(&out, WS_CODE, &code, 0)` **完全一致**（门禁就是这条）。
- **空段规则不变**：链长 0 时 `chain_count` 什么都不记、`put_code_section`
  什么都不写，和旧的 `prepend_count` 对空 `WVec` 的行为一致。
- **释放**：`chain_release` 走完链后逐块 `free`（本运行时是空操作，但语义正确，
  换成真 libc 也不会漏）。

### 10.3 为什么 chunk 是 4 MiB（这是本轮唯一"调"出来的参数）

`lib/rt.c6` 的 `malloc` 在 brk 尾巴不够时**一次性多要 `need + 1 MiB`**，所以每
一次 chunk malloc 都可能在地址空间里多留最多 1 MiB。chunk 越小，chunk 越多，
这笔"每次 malloc 的 1 MiB 余量"就越像死重量；chunk 越大，最后一块未写的尾巴越
大。静态全量发射实测（同一条命令，只改 `W_CODE_CHUNK`，同一采样器）：

| chunk | chunk 数 | VmHWM | VmSize |
|---|---:|---:|---:|
| 1 MiB | 41 | 130,612 KB | 192,140 KB |
| **4 MiB** | **11** | **130,504 KB** | **172,684 KB** |
| 16 MiB | 3 | 130,480 KB | 174,740 KB |

RSS 三者相同（只有写过的字节驻留），差别全在地址空间：1 MiB 那档把
**41 次 × ≤1 MiB 的 brk 余量**又赔回去了，16 MiB 那档则把 6.1 MiB 的未写尾巴
赔回来。4 MiB 是这两笔的交叉点，所以固定在 `1u << 22`。

### 10.4 前后数字（三个尺度，同一命令、同一采样器）

采样器：`spawn` 后立刻开始读 `/proc/<pid>/status`，每 ~1.0–1.2 ms 一轮（
`Atomics.wait` 睡 1 ms），同时记 `VmHWM`/`VmSize` 的最大值；**先校准**：让它采
`node` 分配并逐页触碰 200 MiB → `VmHWM=257,016 KB = 251.0 MiB`（含 node 自身
约 50 MiB 基线，与 §1 的 250.2 MiB 一致），说明既没漏采也没把父进程算进去。
短命进程仍低于采样下限，本轮不涉及。

| 场景 | 指令数 | 改前 VmHWM | 改后 VmHWM | 改前 VmSize | 改后 VmSize | 墙钟（前 → 后） |
|---|---:|---:|---:|---:|---:|---|
| 静态 busybox 全量发射（`--soft-mmu -o`） | 273,379 | 152,284 / 152,280 KB | **130,504 / 130,508 KB** | 213,668 / 213,672 KB | **172,684 / 172,688 KB** | 18.52 / 19.57 s → 18.97 / 19.11 s |
| 静态 busybox `--survey --soft-mmu` | 273,986 | 110,876 KB | **89,116 KB** | 169,384 KB | **133,536 KB** | 18.50 s → 19.11 s |
| 镜像动态对 `--survey --soft-mmu`（2 模块） | 80,265 | 38,524 KB | **34,128 KB** | 73,352 KB | **70,540 KB** | 3.43 s → 3.63 s |

两档全量发射各跑两遍（"前/后"两列里是两个独立 sample），`VmHWM` 的重复性是
±4 KB、`VmSize` ±4 KB；墙钟两档互有胜负（改前 18.52/19.57 s、改后 18.97/19.11 s，
均值 19.05 s vs 19.04 s），在这台 load 4.7 的机器上分辨不出差异——本补丁的收益
是内存，不是速度。动态对用的是 `/tmp/dynroot/{bin/busybox,lib/libc.musl-x86_64.so.1}`
（`instructions=80,265`，比 §6 记的 80,257 多 8 条，fixture 的 libc 与当时不是
同一份；改前/改后是同一份，所以前后可比）。

**赢的是哪一半**（静态全量）：

- **RSS 21.3 MiB 死块** → 这就是 chunk 链的直接效果，实测 `VmHWM −21.3 MiB`
  （22,369,536 B 的死块与 21,780 KB 的实测差值对得上）；
- **地址空间**：预算 `死块 21.3 + 未用尾巴 24.0 − 新链未写尾巴 ~4.0 − 11 次
  chunk malloc 的 brk 余量 ~1.3 ≈ 41.3 MiB`，实测 `VmSize −40.0 MiB`。也就是
  说：**一半（21.3 MiB）是"成长不再留死块"，另一半（约 18.7 MiB）是"容量不再
  过冲"**——即 §7 点的那笔账（按 4 倍翻，85.3 MiB 容量装 41.9 MB 活字节，2.04×）
  真的落地了。

### 10.5 验收

| 验收 | 命令 / 事实 |
|---|---|
| ① **产物逐字节不变（门禁）** | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` → **42,202,113 B**，sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`；改前/改后 `cmp` 相同。**S5f 之后**这条命令的 sha 是 `7a6530ed…`（大小、5 行 `--stats`、`--list` 输出都不变，§6.1.9）；本行保留该切片当时的值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| ② `--stats` 冻结契约 | 两版构建的 6 行 stderr `diff` **为空**：`stats backend=direct funcs=3921 blocks=75178 instructions=273379 … unsupported_insns=0`、`coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`、`stats backend=direct modules=1 relocs=0 copies=0 plts=0` 全部逐字节相同（本补丁没有加任何 stats 行） |
| ③ 单元测试 | `c6c -I src -test src/x64/wasm/{encode,blocks,lower}.c6` = **4 / 13 / 4**，0 failure；`module.c6` **186 个 test、1 个 failure**（`整程序发射：子集外指令是按地址、字节和名字报的编译错误: an unlowered instruction was accepted`）——**这条在只打 7 个补丁的基线树上完全相同**：`d3-s4a-f2xm1` 把 `d9 f0` 变成可降级后，那个 test 的 fixture 就过期了。它不是本补丁引起的，本轮也没动它（BOUNDARIES 只允许在"改动需要"时碰 `module.c6`） |
| ④ 体积五联表 | `node tools/x64lang/wasm-size-report.mjs out.wasm`：raw **42,202,113**、code **41,893,222**、data **296,903**、elem **7,717**、11 个 section 之和 = 文件长度 `ok`；gz 仍是 2,966,888（§8 已说明这是本机 zlib 的差异） |
| ⑤ 端到端能跑（全量） | `X64LANG_BIN=<本补丁构建> node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → **applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184**，26.3 s；harness 用本补丁构建重出的 guest **42,278,564 B / sha256 `b5caf69d…`**，与上一轮 `ch7` 树出的 guest **逐字节相同**（`build/parity/guest.wasm.stamp.json` 记录的 sha 未变，只换了 x64lang 的身份字段）。子集 `--filter '^(ls|cat|sh|grep|df)$'` 5/5 逐字节相同 |
| ⑥ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` S1/S2/S3/S4/S4a/d5-s0/d5-s1/**d5-s2-code-chunks** 全部干净（`d5-s2` 无 offset/fuzz），`diff -r src` 与施工树**完全相同**，`sh build.sh` 通过，重出产物 sha/size 与①一致，且**新构建的二进制与施工树的二进制 `cmp` 相同**（22,233,113 B / 64,051 符号） |

### 10.6 仍然是 O(…) 的东西（更新后的诚实清单）

改后静态全量 130,504 KB，按 §4 的阶段数据 + 本轮实测对账：

| 项 | 量级 | 复杂度 | 能不能再降 |
|---|---:|---|---|
| 成品缓冲 `out`（精确预留，§5.3） | 41.2 MB | **O(输出)** | 不能：产物本身这么大 |
| code 段 chunk 链（活 payload + 最后一块未写尾巴 ~4 MB 地址空间、0 RSS） | 41.9 MB | **O(输出)** | 能，但只剩"拼接时两份"这一条：`put_code_section` 把 41.9 MB 从链里**再拷一份**进 `out`，所以拼接那一刻 code 段活两份。要省这 42 MB 只能让产物不再是连续 slice（按 section 写盘 / `w_take_out` 换成 iovec 形状），会动 CLI 的写盘接口和门禁的"一次 sha 整件产物"，本轮不做 |
| code 段死块 + 容量过冲 | **0**（本轮消掉） | — | 已消掉：死块 21.3 MiB、过冲 24.0 MiB 都不再有 |
| `lift_plan` | 26.2 MB | **O(函数 + 块)** | 能（按需保留/按模块释放），下一项 |
| `x64.wasm.blocks` 每 body 数组 | 13.1 MB | **O(body 数 × 块数)** | 能：池化 `wb_emit` 的 `lab/scratch` 与 `wb_free` 掉的那几块（#2 的活） |
| decode/view scratch | 1.44 MB | **O(最大 body)** | 不能（设计如此） |
| `xid`/`ent` 等每 body 小数组 | <1 MB | O(body 数) | 可顺手池化 |
| ELF 映像 + 窗口表 + D5 位图 | ~3.5 MB | O(模块) | 不能 |

容量过冲这项消掉之后，静态全量的 `VmHWM` 已由"产物大小 × 1 + 一次性表"
主导：130,504 KB ≈ `out` 41.2 MB + code 41.9 MB + `lift_plan` 26.2 MB +
`blocks` 13.1 MB + 其它 ~8 MB。也就是说 code 段这条线上的账已经结清：**下一块
的收益上限是另外两项（plan 26 + blocks 13 ≈ 39 MB，§9 的第 2、4 条），而且都不
再是"输出 × 常数"**；再往后真正的根修仍然在运行时（§9 第 3 条）。

## 11. 切片三：blocks.c6 发射侧数组池化

**一句话**：静态 busybox 全量直出的 `VmHWM` 从 **148.7 MiB** 再降到
**134.5 MiB**（152,280 → 137,768 KB，**−14,516 KB / −9.5%**），静态
`--survey` 从 108.3 MiB 到 94.3 MiB（110,880 → 96,568 KB），镜像动态对
`--survey` 从 38.3 MiB 到 33.6 MiB（39,232 → 34,440 KB）；产物**逐字节不变**
（42,202,113 B，sha256 `fb2f5fa3…`）。根因就是 §7/§10.6 里那「每 body 数组」
一项：`wb_analyse` / `wb_emit` 每个 body 申请一批数组再 `free`，而本运行时的
`free()` 是空操作（§2），于是每个 body 都永久留下自己的块表、标签栈和分析临时区。

补丁：`tools/x64lang/patches/d5-s2-block-pool.patch`（`-p1`，接在 §9 的 7 个
补丁之后，+297/−52 行，只动 `src/x64/wasm/blocks.c6`）。本节数字都是对
lifter `main` `51efc9f` 干净副本按 §1 顺序打 7 个补丁、再打本补丁、
`PATH=/usr/bin:/bin sh build.sh` 之后的实测；「改前」是同一棵树只打前 7 个补丁
的构建。**本节不含 §10 的 chunk 链**；两片叠加（`d5-s2-code-chunks` +
`d5-s2-block-pool`）静态全量实测 **116,044 KB / VmSize 160,412 KB**，产物 sha
不变——两片的收益可以直接相加。

（§9 的条目编号保持原样：本节实现的是 §9 的第 **2** 项——「blocks.c6 池化」；
「切片三」是本轮任务的叫法，不改 §9 的编号。）

**监控方独立复核**（另建 `/tmp/ch9`：S1 + S2 + S3 + S4 + S4a + d5-s0 + d5-s1 +
d5-s2-code-chunks + **d5-s2-block-pool** 九张补丁全干净、`sh build.sh` 通过）：用同一个
2 ms 采样器测得静态全量 **130,512 → 116,044 KB**（与本节 116,044 一致）、静态
`--survey` **89,116 → 74,616 KB**、动态对（镜像自带 busybox + libc）**33,020 →
28,444 KB**；产物 42,202,113 B / sha256 `fb2f5fa3…`，九补丁树与八补丁树的 5 行
`x64lang: stats …` `diff` 为空。**唯一遗留**：`c6c -I src -test src/x64/wasm/module.c6`
此时报 `186 test(s), 1 failure(s)`（「子集外指令…an unlowered instruction was
accepted」）——这是 S4a 把 `d9 f0` 从拒绝改成能发射后测试夹具过期，不是本片引入，
已单独排一张补丁修它（`d3-s4a-fix-tests.patch`）。

### 11.1 改前到底是谁：逐数组一次性计数器

§1 的采样器只能看总量，所以另做了一份**一次性计数器**构建（只存在于施工副本，
已丢弃）：在 blocks.c6 每个 `calloc/malloc/realloc` 点累加实际申请字节，从
`wb_free` 打印累计值。静态 busybox 全量发射（`--argv busybox,--list
--soft-mmu`，3,916 个 body）：

| 数组 | 归属 | 改前 | 改后 |
|---|---|---:|---:|
| `b`（块表，realloc 世代） | WBlocks | 7,376,896 B | 80,896 B |
| 分析临时区（lead/前驱 CSR/DFS 栈/loop mark） | wb_analyse | 2,023,518 B | 196,608 B |
| `lab`（标签栈） | wb_emit | 1,530,592 B | 10,240 B |
| `bid`（指令→块 id） | WBlocks | 1,309,104 B | 9,984 B |
| `order`（逆后序） | WBlocks | 535,328 B | 9,984 B |
| `scratch`（链项缓冲） | wb_emit | 317,384 B | 2,304 B |
| `loop_end`（自然循环区间） | WBlocks | 300,712 B | 9,984 B |
| `nested`（嵌套链缓冲） | wb_emit | 13,696 B | 768 B |
| **合计** | | **13,407,230 B** | **320,768 B** |

改后合计 **320,768 B**，少申请 **13,086,462 B（97.6%）**。稳态容量：
`b` 2,048 块（65,536 B）、`bid/order/loop_end` 各 2,048 项（8,192 B）、
`lab` 1,024 项（8,192 B）、`scratch` 512 项（2,048 B）、分析区 131,072 B。

两处修正 §7 的估计：

1. `b` 不是 ~4.0 MB 而是 **7.38 MB**：旧代码每个 body 从 32 起翻倍 `realloc`，
   而本运行时的 `realloc` 是 `malloc(新容量)+拷贝`，死世代全部留着；静态
   busybox 平均每 body 只 ~19 块，绝大多数 body 付的是「cap 32 的一代」。
2. 「~4 MB 落在 1,167 个 dispatcher 重发上」不成立：计数器显示 3,916 个 body
   只调用了 **4,079 次 `wb_emit`**，即 **163 次**结构化失败后的 dispatcher
   重发（stats 里 `dispatcher=1165` 是**分析阶段**就选定的形态，不是重发）。
   重发那轮的缓冲本来就摊在 `lab/scratch/nested` 里，池化后直接复用同一份，
   不需要额外记账。

### 11.2 三个只增不减的池（以及为什么不会踩到分析结果）

`blocks.c6` 里三块池，各自按「最大 body」长一次，之后反复用：

| 池 | 内容 | 生命周期 |
|---|---|---|
| `wb_anapool` | `b` / `bid` / `order` / `loop_end` | `wb_analyse` 取走，`wb_free` 归还 |
| `wb_arena` | 分析临时数组（leaders、前驱 CSR、DFS 栈、循环标记） | 每次 `wb_analyse` 开头重置，发射阶段不再碰 |
| `wb_evpool` | `lab`、`scratch`、每层嵌套链缓冲 | `wb_emit` 返回即死，重发/下一个 body 直接复用 |

关键不变量与两个保险丝：

- **分析结果在发射期间绝不回收**。`wb_anapool` 只在 `wb_free`（module.c6 里
  `wm_emit_fn` 的 defer，发完一个 body 之后）归还，`wb_analyse` 里不重置它；
  因此 `wb_emit` 读的 `b/bid/order/loop_end` 在整次发射里地址和内容都不动。
  这与 §5.1 的 `WScratch` 是同一个不变量，只是方向相反：那份缓冲一个 body
  从头用到尾，这份缓冲一个 body 用完才还给下一个 body。
- **分析临时区只在下一个 `wb_analyse` 开头重置**，那时上一个 body 已经发完；
  `wb_arena_reset` 只在 `wb_arena_used == 0` 时（重新）分配，不会在已经发出
  指针之后再搬动 arena。
- **保险丝一**：池是「一个 bundle + busy 标志」。如果某个调用方让两个
  `WBlocks` 同时活着，第二个 body 拿不到 bundle，就走**原来的每 body
  `calloc` 路径**（`w->pool == 0`），行为与改前完全一致，只是不省内存。
  module.c6 是串行逐函数处理的，所以这条路径在实测里一次都没走。
- **保险丝二**：`wb_tmp` 请求超出 arena 预算时**回退 `calloc`**（同样回到旧
  路径），而不是让 arena 重新分配。预算按 `40×指令数 + 4 KiB` 预留，而分析
  临时区的上界是 `32×指令数`（峰值实测 131,072 B）。

`b` 还顺带改成**一次性按指令数预分配**（块数 ≤ 指令数，再按 `WB_MAX_BLOCKS`
截断）：旧代码的翻倍 `realloc` 链整个消失，`wb_new_block` 的增长分支只剩
「函数块数超过 65,536」这一条与改前相同的拒绝路径。

### 11.3 四个尺度与验收

同一命令、同一采样器（§1，另加 VmSize 列）、同一台机器；「改前/改后」是两棵
只差本补丁的树。动态对用的是本轮手头的 `/tmp/symroot`（busybox + musl
`libc.musl-x86_64.so.1`，指令数 80,265；§6/§10 用的 `/tmp/dynroot` 已不存在），
绝对值与 §10 略有出入，改前/改后是同一份输入。

| 场景 | 改前 VmHWM | 改后 VmHWM | 省 | 改前 VmSize | 改后 VmSize |
|---|---:|---:|---:|---:|---:|
| 静态 busybox 全量发射 | 152,280 KB | **137,768 KB** | 14,516 KB / 9.5% | 213,668 KB | 201,392 KB |
| 静态 busybox `--survey` | 110,880 KB | **96,568 KB** | 14,312 KB / 12.9% | 169,384 KB | 157,108 KB |
| 镜像动态对 `--survey` | 39,232 KB | **34,440 KB** | 4,792 KB / 12.2% | 78,472 KB | 75,408 KB |

验收：

| 验收 | 命令 / 事实 |
|---|---|
| ① **产物逐字节不变（门禁）** | 静态全量 `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` → **42,202,113 B**，sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`，改前/改后相同。**S5f 之后**这条命令的 sha 是 `7a6530ed…`（大小、5 行 `--stats`、`--list` 输出都不变，§6.1.9）；本行保留该切片当时的值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| ② `--stats` 冻结契约 | `stats` 各行与改前 `diff` 为空（`bytes=42202113`、`blocks=75178`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264` 全部不动；本补丁没有加任何 stats 行） |
| ③ 单元测试 | `c6c -I src -test`：`wasm/blocks` **13/0**、`wasm/lower` **4/0**、`wasm/encode` **4/0**；`wasm/module` **186 项、1 个失败**——与 §10 ⑤ 记的是同一条**改前就有**的失败：`d3-s4a-f2xm1` 让 `d9 f0`（f2xm1）可降级后，该文件的「子集外指令」用例仍拿 `d9 f0` 当拒绝样本；干净 `51efc9f` 是 186/0，7 个补丁之后就是 186/1，与本补丁无关（本补丁一行都没动 module.c6） |
| ④ 体积五联表 | `node tools/x64lang/wasm-size-report.mjs out.wasm`：raw **42,202,113**、code **41,893,222**、data **296,903**、elem **7,717**、11 个 section 之和 = 文件长度 `ok` |
| ⑤ 端到端能跑（全量） | `X64LANG_BIN=<本补丁构建> node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8`：`applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`（25.3 s）；`--filter '^(ls|cat|sh|grep|df|awk)$'` → 6/6 逐字节一致 |
| ⑥ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` 7 个补丁 + **d5-s2-block-pool** 全部干净，`diff -r src` 与施工树完全相同，`sh build.sh` 通过（22,204,247 B / 63,932 符号），用它重出的产物 sha/size/stats/体积表与上表一致 |

### 11.4 还没池的、以及为什么

- `xid` / `ent`（module.c6 里每函数两份 `f->nresume` 大小的数组，<1 MB）没有
  动：它们在 `module.c6`，本轮另一个 worker 拥有该文件；要池化同样是「一个
  bundle + `wb_free` 时机」，可以单独一片做。
- §7 里另外两项（code 段 chunk 链 ~21.3 MB RSS，已由 §10 做掉；`lift_plan`
  26.2 MB）与本项不同源，后者留给 §9 的第 4 项。
- 本轮开始时 blocks.c6 里**没有任何数组已经被回收**（所有 `calloc` 都是每 body
  一次 + 空 `free`）；已经复用的只有上游 `module.c6` 的 decode/view
  `WScratch`（§5.1）与 `encode.c6` 的 code 缓冲（§10），与本项不重叠。

## 12. 切片四：lift_plan 瘦身

**一句话**：静态 busybox 全量直出的峰值 `VmHWM` 从 **130,508 KB** 降到
**119,384 KB**（**−11,124 KB = −10.86 MiB**，−8.5%），`VmSize` 从 **172,688 KB**
降到 **159,552 KB**（−12.83 MiB）；静态 `--survey` **89,116 → 77,980 KB**
（−10.87 MiB），动态对 `--survey` **33,020 → 30,364 KB**（−2.59 MiB）。产物
**逐字节不变**（sha256 `fb2f5fa3…`、42,202,113 B）。省下来的不是"产物变小"——
一个字节都没少——而是 §7/§10.6 一直挂着的那笔 `lift_plan` 26.2 MB 里的
**11.1 MB**：一张**只用来数数**的 9.2 MB 分派表，和一份**逐字段相同**的块表副本
1.7 MB。

补丁：`tools/x64lang/patches/d5-s3-plan.patch`（`-p1`，接在 S1 → S2 → S3 → S4 →
S4a → d5-s0 → d5-s1 → **d5-s2-code-chunks** 之后，**+212/−50** 行，只动
`src/x64/lift/{driver,export,dispatch,discover}.c6`；`src/x64/wasm/*.c6` 与
`src/x64/link*.c6` 一行未动）。本节数字都是同一台机器、同一个 §1 采样器（另记
`VmSize`；先按 §1 校准：node 分配 200 MiB → **250.0 MiB**，与 §1 的 250.2 一致），
「改前/改后」是两棵只差这一个补丁的树。

**监控方独立复核**（另建 `/tmp/ch11`：S1 + S2 + S3 + S4 + S4a + **d3-s4a-fix-tests** +
d5-s0 + d5-s1 + d5-s2-code-chunks + d5-s2-block-pool + **d5-s3-plan** 十一张补丁依次
`-p1` 全干净、`sh build.sh` 通过）：静态全量 **116,044 → 104,904 KB**、静态 `--survey`
**74,616 → 63,464 KB**（都 −10.9 MiB，与本节一致）；产物仍是 42,202,113 B / sha256
`fb2f5fa3…`，十一补丁树与十补丁树的 5 行 `x64lang: stats …` `diff` 为空；单元测试
`wasm/module` **186/0**、`wasm/blocks` 13/0、`wasm/lower` 4/0、`wasm/encode` 4/0、
`lift` 512/0、`link` 52/0（`module` 那条 1 failure 已由 `d3-s4a-fix-tests.patch` 修掉，
本片不再携带它）。

### 12.1 26.2 MB 里到底装的是什么（逐个检查点埋点，已丢弃）

一次性的 `fprintf` 探针（读 `/proc/self/statm` 打当前 RSS）插在 `lift_plan()`
的每个阶段边界上，静态 busybox `--survey --soft-mmu`：

| 检查点 | 改前 RSS | 改后 RSS | 那一段在做什么 |
|---|---:|---:|---|
| `plan:entry` | 2,332 KB | 2,400 KB | `lift_plan` 入口（ELF 映像已在） |
| 解码工作缓冲就位 | 6,908 KB | 6,916 KB | `insns` / `leaders` / `fixups` |
| `Prog` | 6,940 KB | 6,948 KB | `calloc(1, sizeof(Prog))` |
| `lf_discover` 结束 | 8,416 KB | 8,484 KB | 函数表、块标签表、种子 |
| `lf_prescan` 结束 | 14,704 KB | 14,772 KB | **块记录全部就位**（6.0 MB 各代） |
| `lf_collect_exports` | 14,704 KB | 14,772 KB | 静态 busybox 无导出，0 |
| **dispatcher** | **24,264 KB** | **14,868 KB** | 改前：`calloc(75,375 × 128 B)`；改后：只数（31 KB 认领集合） |
| `PlanFunc` 表 | 24,328 KB | 14,932 KB | 3,932 × 24 B |
| **plan 完成** | **26,100 KB** | **15,024 KB** | 改前：再 `calloc` 一份 71,439 × 24 B 的块表并逐字段拷 |

按分配点摊开的账（静态 busybox：`insn_cap` 16,384、`total_funcs` 3,932、
`nblocks` 71,439、`capblocks` 131,072、`ndisp` 57,713、`nplt` 0、`nexports` 0）：

| 分配点 | 字节 | 记账 |
|---|---:|---|
| `p->disp`：`DispCase` ×（3,932+4+71,439+0 = **75,375** 行） | **9,648,000** | 一行 128 B = `addr/rt/block/ord/fn_addr` + **`name[96]`**；plan 从整张表里只取一个数 `ndisp` |
| `p->blocks`：`BlockCase` 各代 24 B ×（256+512+…+131,072 = 261,888 行） | **6,285,312** | 最终 cap 131,072 只装 71,439 行；被取代的 9 代永久驻留（§2） |
| `insns`：16,384 × `sizeof(Insn)` 152 | 2,490,368 | **O(最大 body)**，设计如此（stripped 镜像走 `LF_SYNTH_MAX_BYTES` 16 KiB 下限） |
| `fixups`：16,384 × `sizeof(Fixup)` 112 | 1,835,008 | 同一形状的第二份工作缓冲；prescan 写、发射读 |
| `out->blocks` 副本：71,439 × `sizeof(PlanBlock)` 24 | 1,714,536 | 与 `BlockCase` **逐字段相同**，只是为了"所有权"再拷一份 |
| 发现期表：函数表各代 120 × 8,191 = 982,920 + `xblocks` 32,256 + rel32 基址 2,048 + skip 行 2,304 | 1,019,528 | 实测这一段（含页粒度）1,536 KB |
| `out->funcs`：3,932 × `sizeof(PlanFunc)` 24 | 94,368 | 真正的 plan 产物 |
| `leaders`：16,384 × 1 | 16,384 | |
| `Prog`（含 `LiftMod mods[16]` 的 init/fini 数组） | 34,344 | |
| 记账残差（页粒度 + 未逐项拆开的短命分配） | ~1.2 MB | **5%**，不假装精确 |

合计 **23,137,848 B ≈ 22.6 MiB**，对实测 23,768 KB（26,100 − 2,332）差 ~1.2 MB。
一句话：**这 26.2 MB 里 11.1 MB 是"plan 根本用不到的表"**——一张按 128 B/行存的
分派表（其中 96 B 是 IR 名字）只贡献了一个 `ndisp`，一份块表副本只贡献了同样的
三个字段——而不是"plan 太大"。

### 12.2 改了什么（两件事）

**① plan 期的分派表只数不建**（`export.c6` 新增 `lf_count_dispatch`）。合并规则
一条不改：先一函数一行（`skip` 的不算）、每个用到的运行时 trampoline 一行（这两类
**无条件**追加，和发射器一样），再 `.plt` 别名（**先查重**再追加），最后按
`cmp_block` 排序后的块记录、每个**不同**地址一行（嵌套片段取 run 的首行＝最外层
owner）。只把"行"换成"一个 `u64`"：

- 认领集合 =（函数 + trampoline + 被接受的 `.plt` 别名）的地址，静态 busybox
  **3,936 × 8 B = 31 KB**（原来是 75,375 × 128 B）；
- 函数/trampoline 地址**排序一次**后二分查找；`.plt` 别名追加在尾部线性扫（这份
  输入 0 行）；
- **块这一路不需要进集合**：走查按地址升序、每个地址只出现一次，所以"地址 ≤ 上一个
  被接受的块地址"就等价于"已经被认领过"（当初要么被追加、要么被函数/`.plt` 挡下）；
- 那个"两行抢同一个地址"的内部断言照样保留：能撞车的只有两类**无条件**追加的行，
  所以对排序后的 `claim` 做相邻比较就等于原来的"排序后整表比较"，连报错文本都一样；
- 发射路径（`lift_program`）**仍然**调 `lf_build_dispatch`，那张表它真要用来写
  `@x64_dispatch_*`，一个字节没动；plan 期 `p->disp` 保持为 0。

**② 块表不再拷一份**（`driver.c6` + `discover.c6` + `export.c6`）：`struct BlockCase`
与 `struct PlanBlock` 合成一个类型——后端只读 `addr`/`fn_addr`/`named`，而 leader
记录本来就带这三个字段；`mod` 留作分派合并的簿记（`lf_func_in` 要它），正好落在
原来 `bool` 后面的填充里，**行宽仍是 24 B**。`lf_count_dispatch` 就地排序后由
`lift_plan` **转移所有权**（`out->blocks = p->blocks; p->blocks = 0;`），所以既不会
重复申请也不会重复释放。

**没动的**：`Insn`/`Fixup` 工作缓冲（解码路径的必须，O(最大 body)）、发现期的函数表
增长（1→4096 各代）、块记录数组的翻倍增长（见 §12.6）。

### 12.3 前后数字（三个尺度，同一采样器）

| 场景 | 改前 VmHWM | 改后 VmHWM | 省 | 改前 VmSize | 改后 VmSize | 墙钟（前 → 后） |
|---|---:|---:|---:|---:|---:|---|
| 静态 busybox 全量发射（`--soft-mmu -o`） | 130,508 KB | **119,384 KB** | 11,124 KB = **10.86 MiB** / 8.5% | 172,688 KB | **159,552 KB** | 18.96 s → 7.55 s |
| 静态 busybox `--survey --soft-mmu` | 89,116 KB | **77,980 KB** | 11,132 KB = **10.87 MiB** / 12.5% | 132,516 KB | **119,376 KB** | 19.0 s → 7.5 s |
| 镜像动态对 `--survey --soft-mmu`（2 模块） | 33,020 KB | **30,364 KB** | 2,656 KB = **2.59 MiB** / 8.0% | 65,424 KB | 65,272 KB | 3.5 s → 1.9 s |

重复性：静态两档 `VmHWM` ±4 KB（130,508/130,508、89,112/89,116；
119,384/119,384、77,980/77,976）；动态对 `VmHWM` ±0.7 MB（改前 33,020/33,712/
33,020、改后 30,364/31,076/30,044，表里取中位），`VmSize` 那一档在改前有
65,424/70,540 两个模态（brk 尾巴是否装得下），所以动态对的 `VmSize` 不作结论。

**对账**（plan 检查点，改前 → 改后）：静态 **26,100 → 15,024 KB（−11,076 KB）**，
动态对 **13,624 → 10,692 KB（−2,932 KB）**。两笔账能对上：

- 静态：`disp` 75,375 × 128 B = 9,648,000 B = 9,421.9 KB，块表副本 71,439 × 24 B =
  1,714,536 B = 1,674.4 KB，**合计 11,096.3 KB**，实测 −11,076 KB（差 20 KB，页粒度）；
- 动态：`disp` 20,033 × 128 B = 2,504.1 KB + 副本 18,113 × 24 B = 424.5 KB =
  **2,928.6 KB**，实测 −2,932 KB。

**和 §11 的叠加**（另一条链，10 张补丁：S1..S4a + d5-s0 + d5-s1 +
d5-s2-code-chunks + d5-s2-block-pool + **d5-s3-plan**，全部 `-p1` 干净、
`sh build.sh` 通过）：静态全量 **116,044 → 104,904 KB**（−11,140 KB，`VmSize`
147,276 KB）、静态 `--survey` **74,616 → 63,472 KB**（−11,144 KB）、动态对
**28,444 → 26,172 KB**（−2,272 KB）；产物仍是 42,202,113 B / `fb2f5fa3…`。两片
的收益确实可以相加：一片在 wasm 侧每 body 数组、一片在 lift 侧一次性表。

### 12.4 顺手赚到的：墙钟 2.5×

静态全量从 **18.96 s 降到 7.55 s**、`--survey` 从 19.0 s 降到 7.5 s。原因不是"内存
少了"（省 11 MB 不足以解释），而是旧 `lf_build_dispatch` 的"这个地址是否已被认领"
是**每条块记录都线性扫一遍已建好的行**：71,439 块 × 平均约 3 万行 ≈ **2×10⁹ 次**
128 B 跨步比较，且表有 9.2 MB、几乎每次比较都是 cache miss。`lf_count_dispatch`
把它换成 31 KB 集合上的二分查找加上面那条"升序即已认领"规则。**注意**：IR 链
（`lift_program`）仍然付这笔 O(块数 × 行数)，本补丁没碰它。

### 12.5 验收

| 验收 | 命令 / 事实 |
|---|---|
| ① **产物逐字节不变（门禁）** | 静态全量 `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` → **42,202,113 B**，sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`；改前/改后用 `cmp` 相同（10 张补丁的叠加树同样相同）。**S5f 之后**这条命令的 sha 是 `7a6530ed…`（大小、5 行 `--stats`、`--list` 输出都不变，§6.1.9）；本行保留该切片当时的值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| ② `--stats` 冻结契约 | 两版构建的 5 行 stderr `diff` **为空**：`stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216 bytes=42202113 structured=2751 dispatcher=1165 reachable=3916 plan=3932 direct_functions=3916 direct_insns=273379 unsupported_insns=0`、`coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`、`stats backend=direct modules=1 relocs=0 copies=0 plts=0`（本补丁没有加任何 stats 行） |
| ③ `--survey` 行 | 静态 `plan=3932 reached=3916 emitted=3930 functions=3935 blocks=75365 structured=2763 dispatcher=1167 cfgs_irreducible=802 cfgs_indirect=180 refused=0 instructions=273986 syscalls=220 blocks_model=75365 lifter_blocks=71439 first_refusal=0x0000000000000000` 逐字节相同；动态对那 5 行（含 `module=0/1`、`refusal x87=12`）也 `diff` 为空——`dispatcher=` 在 survey 行上是 wasm 侧计数，`Plan.dispatcher` 的数值同样一致（见 ②的对账） |
| ④ 单元测试 | `c6c -I src -test`：`wasm/module` **186**、`wasm/blocks` **13**、`wasm/lower` **4**、`wasm/encode` **4**（其余模块一并跑过，改前/改后逐项相同）：`lift` **512**、`lower` **425**、`machine` **177**、`decode` **129**、`link` **52**、`elf` **20**、`ir` **12**、`diag` **6**、`hash` **5**、`wasm/alu` **23**、`wasm/flags` **9**、`types` **3**，全部 0 failure；唯一失败是 §10 ⑤/§11 记过的那条**改前就有**的 `wasm/module`「子集外指令…an unlowered instruction was accepted」（S4a 把 `d9 f0` 改成可降级后夹具过期），两棵树完全相同 |
| ⑤ 体积五联表 | `node tools/x64lang/wasm-size-report.mjs out.wasm`：raw **42,202,113**、code **41,893,222**、data **296,903**、elem **7,717**、11 个 section 之和 = 文件长度 `ok`；gz 仍是 2,966,888（§8 已说明是本机 zlib 的差异） |
| ⑥ 端到端能跑（全量） | `X64LANG_BIN=<本补丁构建> node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → **applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184**（25.2 s）；harness 用本补丁构建重出的 guest **42,278,564 B / sha256 `b5caf69d…`**，与 §10.5 ⑤ 记的**逐字节相同**；子集 `--filter '^(ls|cat|sh|grep|df|awk)$'` 6/6 |
| ⑦ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` 9 张全部干净（`d5-s3-plan` 无 offset/fuzz），`diff -r src` 与施工树**完全相同**，`sh build.sh` 通过（22,240,707 B / 64,065 符号），**新构建的二进制与施工树二进制 `cmp` 相同**，用它重出的产物 sha/size 与 ① 一致 |

### 12.6 仍然是 O(…) 的（更新后的诚实清单）

改后 plan 检查点 15,024 KB（其中 `lift_plan` 自己占 12.6 MB，其余 2.4 MB 是它之前
就有的 ELF 映像）：

| 项 | 改前 | 改后 | 复杂度 | 能不能再降 |
|---|---:|---:|---|---|
| 分派 `DispCase` 表 | 9.2 MB | **0**（认领集合 31 KB） | 曾是 O(函数 + 块) × 128 B | 已消掉；`lift_program` 那份还在，但那是发射器要用的行 |
| 块表副本 | 1.7 MB | **0**（转移所有权） | — | 已消掉 |
| 块记录各代 `BlockCase`/`PlanBlock` | 6.0 MB | 6.0 MB | **O(块数)**，翻倍增长 | 能，**下一个目标**：3.0 MB 是被取代的死代（131,072 行的 cap 只装 71,439 行），能靠"分块追加 + 各块排序后归并进精确容量的最终表"降到 ~3.4 MB；代价是排好序的最终表要一次归并，且不能动块的相对顺序（门禁） |
| `insns` + `fixups` | 4.1 MB | 4.1 MB | **O(最大 body)** | 不能：`invcap = 16,384`（stripped 镜像下限），两条工作缓冲按指令索引；真正的解法仍是 §9 第 3 条（运行时给真 `free()`） |
| 发现期表（函数表各代 + 块标签 + 种子） | 1.5 MB | 1.5 MB | O(函数) | 能（同样的"各代死块"问题，~1 MB） |
| `PlanFunc` / `leaders` / `Prog` | 0.14 MB | 0.14 MB | O(函数) | 不能（`PlanFunc` 就是产物） |
| 记账残差 | ~1.2 MB | ~1.0 MB | — | 页粒度 + 短命分配 |

放到整程序上看：静态全量 119,384 KB ≈ `out` 41.2 MB（§5.3）+ code 段 chunk 链
41.9 MB（§10）+ **plan 15.0 MB** + `blocks.c6` 13.1 MB（§11 已降到 ~0.3 MB，两片
叠加后静态全量 **104,904 KB**）+ 其它 ~8 MB。也就是说 §10.6 那张表里 plan 这一行
从 **26.2 MB 变成 15.0 MB**，剩下的每一分钱都还在 §10.6/§12.6 点过的位置上：**不再
有"plan 用不到的表"**，只有 O(块数) 的死代和 O(最大 body) 的工作缓冲。
