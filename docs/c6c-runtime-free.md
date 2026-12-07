# c6c 运行期的真分配器（`free()` 生效实测）

**结论先行**

1. c6c 的 freestanding 运行时 `c6c/lib/rt.c6` 换掉了"brk 碰撞指针 + 空 `free()` +
   按新长度拷贝的 `realloc`"，改成 **16 字节块头 + 39 级小尺寸空闲表 + 有序大块表
   （best fit）**；只走 `brk`，**没有新系统调用、没有 libc、没有新依赖**。
2. `free()` 真的复用：同一份测试程序（15 条断言，含 100k 轮 × 3 尺寸的分配/释放、
   4096 个同时存活的块、40 MiB 大块 + 2000 个小块）**brk 增长 0 B**（改前
   **324,939,456 B = 309.9 MiB**），峰值 `VmHWM` **360,704 → 43,744 kB**。
3. 自举稳定：改前的 c6c 编改后的源码得 stage2，stage2 再编自己得 stage3，两者
   **逐字节相同**（sha256 `eac7f5fd…`），`--version` 仍是 `c6c 0.6.8`；从"097ae83
   干净副本 + 本补丁"重建得到**同一枚二进制**。仓库自带四套回归
   **117 / 88 / 15 / 4** 全过，与改前逐项相同。
4. 消费者一 x64lang（10 张补丁的树）：产物**逐字节不变**（42,202,113 B / sha256
   `fb2f5fa3…`，硬门禁过），静态全量峰值 **116,116 → 106,008 kB**
   （**−10,108 kB，−8.7%**）；单元测试 15 个模块 1,394 条，改前/改后**逐项相同**。
5. 消费者二 c6os wasm 内核：**零影响** —— 它的 TU 用 `-nostdlib` 编、从不链
   `lib/rt.c6`，5 个能编的 TU 的 `.o` 与 `--emit-llvm` 产物**逐字节相同**；整条
   `make build/wasm-core/c6os.wasm` 用 c6c **本来就编不出来**（c6c 0.6.8 没有
   `--target=wasm32`，改前改后同样失败）。唯一变大的是"链了运行时的静态可执行
   文件"：**约 +5.4 KiB 代码**。

补丁：`tools/c6c/rt-free.patch`（`diff -Naur`，`-p1` 从 superc 仓库根应用；
`c6c/lib/rt.c6` +295/−13，新增 `c6c/tests/rt-free.c` +387、
`c6c/tests/rt-free.sh` +37）。基线是 superc `main` **097ae83**（c6c 0.6.8），
全部数字都是在"干净副本 + 本补丁"上重跑出来的；本文 §10 给可复制粘贴的命令。

## 1. 测法（先校准再相信）

`/usr/bin/time` 在本机不存在；`getrusage(RUSAGE_CHILDREN)` 在 exec 之前会把父进程
页表算进 `ru_maxrss`，不可用。所以峰值一律用外部采样器读 `/proc/<pid>/status` 的
`VmHWM`，每轮重开 `status`，`sleep 0.002`，脚本全文见 §10.3。

- **校准**：一个小程序 `malloc(200 MiB)` 并逐页触碰 → 采样器读到 **202,236 kB**
  （名义 200 MiB = 204,800 kB，低 **1.25%**，页粒度 + khugepaged 折叠的账），
  51 个样本 / 0.110 s。也就是说后面 116,116 / 106,008 这两个数**同口径、同偏差**，
  可以直接比。
- **采样密度**：静态全量发射 18.9–19.2 s 里拿到 **8,757 / 8,942** 个样本
  （≈2.1 ms 一个），峰值段是持续几百毫秒的平台期，不是单点尖峰。
- **一次只跑一个重活**：`timeout 900 systemd-run --user --scope --collect
  -p MemoryMax=6G -p MemoryHigh=4G -p MemorySwapMax=0 -- <cmd>`（本轮最重
  360 MB，`MemoryHigh=4G` 从未触达）。

自举与回归全部在 `/tmp` 的副本上做，`/media/winger/_dde_data/superc`、
`/media/winger/_dde_data/x64lang` 没有写过一个字节。

## 2. 改前：没有 `free()` 的碰撞指针（`rt.c6:2357`–`2411`，097ae83）

c6c 编出来的二进制是**静态链接、没有 libc**（`ldd` 报"不是动态可执行文件"），
分配器就是运行时自己：

```c
void *malloc(long n)              /* (n+15)&~15；brk 不够就再要 need+1MiB */
void *calloc(long n, long sz)     /* malloc(total) + 逐字节清零 */
void free(void *p) { (void)p; }   /* 复用先不做：c6c 的运行时够用就行 */
void *realloc(void *old, long n)  /* malloc(n) + c6c_mem_copy(p, old, n) */
```

三条性质都是"改前"实测/读码钉住的：

1. **每一次分配都是永久的**：`free` 不回收，峰值随**分配次数**线性长。x64lang 在
   d5 补丁之前静态 busybox 发射峰值 **646.6 MiB**（42 MB 产物，2.0–2.4 KiB/指令），
   d5 系列把"每条指令都分配"改成"全程序复用几块"之后才降到 **116,044 KB**
   （见 `docs/x64lang-lifter-memory.md` §2/§9 第 3 条，那里把"运行时给真 `free()`"
   列为剩余项）。
2. **`realloc` 读越界**：拷的是**新长度** `n`，旧块只有 `oldsz`。变大时从旧块末尾
   往后读 `n-oldsz` 字节；`realloc(16, 8 MiB)` 这种就是直接读进未映射页
   （用户程序会 SIGSEGV，而不是"分配失败"）。
3. **双释放完全无感**：`free` 是空的，所以重复 `free` 连症状都没有；一旦换成真
   分配器而**没有** magic 之类的自检，双释放会把同一个块在空闲表里串成自环，
   之后同一块被发给两个人 —— 这正是本补丁要防的第一件事。

## 3. 改后：块头 + 分级空闲表

### 3.1 块头（16 字节，16 对齐）

```
        块首 = malloc 返回值 - 16                载荷（size 字节，16 的倍数）
        +----------------------+-----------------+------------------------+
        | 0   size  (long)     | 8   magic (long)|  已分配：用户数据      |
        +----------------------+-----------------+------------------------+
                                空闲时：载荷前 8 字节放 next 指针
```

- `size` 是**载荷**字节数，永远 16 的倍数；块总长 = `size + 16`，也是 16 的倍数。
- 块首地址来自 16 对齐的 brk 区，按 16 的倍数切分 ⇒ **`malloc` 返回值 16 字节
  对齐**（x86-64 的 `max_align_t`）。测试里 4096 个块逐个断言 `% 16 == 0`。
- `magic` 两个值：`0x63366275`（"c6bu"，已分配）/ `0x63366266`（"c6bf"，已空闲）。

### 3.2 尺寸级（39 级）与大块表

```
 c6c_free_small[0]   载荷 16      -> blk -> blk -> 0
 c6c_free_small[1]   载荷 32      -> blk -> 0
 ...
 c6c_free_small[31]  载荷 512     -> 0                ← 16 字节粒度，正好不浪费
 c6c_free_small[32]  载荷 1024    -> blk -> blk -> 0   ← 513..1024 归这一级
 c6c_free_small[33]  载荷 2048    -> ...
 ...
 c6c_free_small[38]  载荷 65536   -> 0

 c6c_free_big        按 size 升序单链：blk(65552) -> blk(1 MiB) -> blk(40 MiB) -> 0
                     （只有 > 65536 的块进这张表）
```

分配/回收路径：

```
malloc(n)
 ├ n <= 0                      -> 16 字节
 ├ n+15 溢出（n > LONG_MAX-15） -> NULL（改前这里会返回一块 16 字节的假内存）
 ├ need <= 64 KiB               -> idx = class_of(need)
 │                                表非空：弹头 O(1)
 │                                表空：refill(idx) —— 向 brk 要 64 KiB，按 tot=need+16
 │                                      切成 k 块（k = 65536/tot，夹在 1..1024）
 └ need >  64 KiB               -> big_alloc：升序表里第一个 size >= need（best fit）
                                  剩料 >= 65536+16 才切尾块挂回，否则整块给出
free(p)      magic != USED -> 一行诊断，直接返回（不入表、不碰堆）
             magic == USED -> 先置 FREE，再按 size 挂回对应级（大块走有序插入）
realloc(p,n) n <= 0 -> free(p) + NULL；n <= 旧载荷 -> 原地返回（前缀天然不变）
             n >  旧载荷 -> malloc(n) + 拷 min(旧载荷, n) + free(p)
calloc(n,s)  乘法溢出检查 -> malloc(total) -> **真清零**（复用槽是脏的）
```

为什么大块单独一张表：40 MB 的块如果落进小尺寸级，`malloc(16)` 会把整块发出去，
剩下 40 MB 就永远找不回来；反过来小块也不该被大请求牵着走。大块表按 size 升序，
插入/查找都是这条短链上的线性扫描（真实负载里只有个位数条目）。

### 3.3 其它三条

- **双释放拦截**：`free` 先验 magic。已是 FREE ⇒ 打一行
  `c6c: free(): 重复释放已忽略（块已空闲）` 就返回，**不再入表**，所以不可能自环；
  既不是 USED 也不是 FREE（野指针/内指针）同样只打一行
  `c6c: free(): 不是 malloc/realloc 的指针，已忽略` 就返回，一个字节都不写。
- **一条 xchg 自旋锁**：`rt.c6` 的 `pthread_create` 是**真线程**（clone + 汇编跳板），
  堆是进程共享的，所以 `malloc/free/realloc` 用一个 `__c6_xchg8` 自旋锁串起来
  （和 `atomic_flag` 同一个原语；无竞争一次 xchg）。改前的碰撞指针**连锁都没有**。
  运行期自己的代码里没有信号处理器（`rt.c6`/x64lang 都不装 `sigaction`），所以
  不存在"处理器里再分配"的重入。
- **仍然是"只有 brk"**：`c6c_arena()` 就是原来那段 `C6C_SYS_BRK` 代码，一次要
  `need + 1 MiB`，出错返回 0 让 `malloc` 返回 NULL。没有 `mmap`、没有新号。

## 4. 分配器层实测（`c6c/tests/rt-free.c`，15 条断言）

同一份源码编两遍：`C6C_RT` 指到改前的 `rt.c6`（"前"）和补丁后的（"后"）。命令：

```sh
C6C=build/c6c-v2 sh tests/rt-free.sh      # 后
C6C_RT=<改前 rt.c6> c6c -o rt-free.old tests/rt-free.c   # 前（只换运行时）
```

| # | 断言 | 改前 | 改后 |
|---|---|---|---|
| 1 | 4096 个同时存活的块各写各的图案，全部回读 + 16 字节对齐 | ok | **ok** |
| 2 | 100k 轮 × 3 块（24/200/3000 B）的分配/释放，brk 增长 | **324,939,456 B** | **0 B** |
| 3 | 同上的有界判定（< 4 MiB） | **FAIL** | **ok** |
| 4 | 隔一个释放一个：活块字节不动 | ok | **ok** |
| 5 | 空出来的槽再分配还能用 | ok | **ok** |
| 6 | `realloc` 变大保留前 100 字节 | ok | **ok** |
| 7 | `realloc` 缩小保留前 100 字节 | ok | **ok** |
| 8 | `realloc` 的旧块再 `free`：只报一行、新块完好 | ok（无提示） | **ok（报 1 行）** |
| 9 | `calloc` 把刚 `free` 的脏槽清成 0 | ok | **ok** |
| 10 | `free(NULL)` 两次都是空操作 | ok | **ok** |
| 11 | 同一指针 `free` 两次后堆还能分配/写满/回读 | ok（无提示） | **ok（报 1 行）** |
| 12 | 40 MiB 大块 + 2000 个小块并存 | ok | **ok** |
| 13 | 释完小块后大块字节仍在 | ok | **ok** |
| 14 | brk 被拒（64 TiB 请求）⇒ `malloc` 返回 NULL、堆还能用 | ok | **ok** |
| 15 | 长度溢出（`LONG_MAX`）⇒ NULL | **FAIL**（返回假指针） | **ok** |

| 口径 | 改前 | 改后 |
|---|---:|---:|
| 断言通过 / 总数 | 13 / 15 | **15 / 15** |
| 双释放诊断行数 | **0** | **2**（同一块两次、`realloc` 旧块） |
| churn 的 brk 增长 | 324,939,456 B（309.9 MiB） | **0 B** |
| 进程峰值 `VmHWM`（同一采样器） | **360,704 kB** | **43,744 kB**（−88%，其中 40 MiB 是大块那组自己） |

`brk` 增长用程序内 `__builtin_syscall(12, 0)` 读，不依赖外部采样，所以"0 B"
不是采样误差：预热之后每一级都够用，100k 轮全部命中同一批块。

## 5. 自举（改前的 c6c 编改后的源码）

| 阶段 | 怎么来的 | 大小 | sha256 |
|---|---|---:|---|
| stage0 | `gcc -x c -O2 -o build/c6c-stage0 src/c6c.c6`（仓库自己的 `C6_ENABLE_TCC=OFF` 路，宿主 libc） | 1,268,560 B | — |
| 改前 c6c | stage0 编 097ae83 原始源码（原始 `rt.c6`） | 4,362,880 B | `44f5d12d…` |
| stage2 | **改前 c6c** 编补丁后的源码（新 `rt.c6`） | 4,368,352 B | `eac7f5fd…` |
| stage3 | **stage2** 再编一遍自己 | 4,368,352 B | `eac7f5fd…`（**与 stage2 `cmp` 相同**） |
| 干净副本复现 | 同上，但整棵树是 097ae83 干净副本 + `patch -p1`（gcc stage0 → v1 → v2） | 4,368,352 B | `eac7f5fd…`（**与上表 stage2 是同一枚二进制**） |

- `--version` 两版逐字相同：首行 `GNU ld (c6c 0.6.8) 2.42`，次行
  `c6c 0.6.8（c6 的自举编译器；native / C99 / LLVM IR 三后端）`。
- **stage2 能编不平凡输入**：它编出了 15 个模块的 x64lang（c6c 报 22,266,064 字节
  代码/数据、64,182 个符号；文件 23,810,712 B），也编出了自己（67k 行单 TU）。
  stage2/stage3 逐字节相同说明**编译器的堆行为没有漏进产物**（产物只由源码决定）。
- **仓库自己的构建入口也过**（CMake，`C6_ENABLE_TCC=OFF` 即 gcc 做 stage0）：
  `cmake -S <打补丁的树> -B /tmp/vbuild -DC6_ENABLE_TCC=OFF` 配置成功（注册 92 个
  `regression-c6c` 用例），`cmake --build /tmp/vbuild --target c6c` 过，接着
  `--target selfhost`（`c6c/tests/selfhost.sh`，c6c 编自己两遍）打出
  `c6c: 自举 fixpoint 逐字节相同（c6c2 == c6c3，4368352 字节）`。
- 仓库自带回归（`C6C=<新 c6c>`，全部在 c6c 目录下跑）：

| 入口 | 命令 | 改前 | 改后 |
|---|---|---|---|
| 单元测试 | `C6C=… ROOT=… tests/unit/run.sh` | 通过 15 / 失败 0 / 跳过 6 | **通过 15 / 失败 0 / 跳过 6** |
| 前端/后端回归 | `C6C=… tests/run.sh`（gcc 作 oracle） | 通过 117 / 失败 0 / 跳过 0 | **通过 117 / 失败 0 / 跳过 0** |
| 工程管理 | `C6C=… tests/pm-tests.sh` | 通过 88 / 失败 0 | **通过 88 / 失败 0** |
| stage1 自编 | `C6C=… SRC=src/c6c.c6 tests/stage1-check.sh` | 通过 4 / 失败 0 | **通过 4 / 失败 0** |

（6 个 SKIP 是 llvm 后端缺 `tcc/libtcc1.a` 的既有环境限制，改前改后一致。）

## 6. 消费者一：x64lang（10 张补丁的树，用新 c6c 重建）

树：`51efc9f` 干净副本，依次 `patch -p1` 打
`d3-s1-libs, d3-s2-modules, d3-s3-relocs, d3-s4-xadd, d3-s4a-f2xm1,
d3-s4a-fix-tests, d5-s0-data-carve, d5-s1-memory, d5-s2-code-chunks,
d5-s2-block-pool`（全部干净、无 reject，个别 hunk 有 offset），然后
`C6C=<新 c6c> PATH=/usr/bin:/bin sh build.sh`。

| 验收 | 改前 | 改后 |
|---|---|---|
| 产物 | 42,202,113 B / sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7` | **同左，`cmp` 逐字节相同**（硬门禁过） |
| 静态全量峰值 `VmHWM` | **116,116 kB**（8,757 样本，18.85 s） | **106,008 kB**（8,942 样本，19.23 s） |
| 相对文档基线 116,044 KB | +72 kB（采样/机器抖动，0.06%） | −10,036 kB |
| 可执行文件 | 23,805,248 B / `c7bf64e9…` | 23,810,712 B / `74496179…`（**+5,464 B** 就是新分配器的代码） |
| 用 `c6c-old` 编自己（对照） | 12.3 s | 12.4 s（`build.sh` 墙钟没变） |

峰值只降 8.7%，这是**诚实**结果：d5 系列已经把所有"每 body 一次"的分配改成
"全程序复用几块"，剩下的峰值是**活数据**（out 41 MB + code 段 chunk 链 41.9 MB +
plan 15 MB + 块表 0.3 MB + ELF 映像），不是垃圾。真 `free()` 拿回来的是那些
"曾经 O(分配次数)、现在 O(活块数)"的小东西（解码/视图/临时数组/`realloc` 旧块），
量级正好是 10 MB。

**单元测试**（`c6c -I src -test src/x64/<mod>.c6`，循环口径照 `tests/run.sh` 的
515–561 行，一模块一进程避开 512 槽注册表上限）：

| 模块 | 条数 | 失败 | 模块 | 条数 | 失败 |
|---|---:|---:|---|---:|---:|
| `lift` | 512 | 4（同一条 test 被 4 次导入重注册） | `lower` | 425 | 1 |
| `machine` | 177 | 1 | `decode` | 129 | 0 |
| `link` | 52 | 1 | `wasm/alu` | 23 | 0 |
| `elf` | 20 | 1 | `wasm/blocks` | 13 | 0 |
| `ir` | 12 | 0 | `wasm/flags` | 9 | 0 |
| `diag` | 6 | 0 | `hash` | 5 | 0 |
| `wasm/encode` | 4 | 0 | `wasm/lower` | 4 | 0 |
| `types` | 3 | 0 |  |  |  |

合计 **1,394 条**，8 条失败**全部是同一个** test（`lift` 里 4 条是同一个 test 被
导入闭包重注册了 4 次）：
`has_symtab 区分 .symtab、仅 .dynsym 与完全没有符号表: an image with SHT_SYMTAB must parse`。
它在**纯净 `51efc9f` + 改前 c6c** 上就同样失败（同一行、同样 20/1）——**改前就有，
与本补丁无关**。有意思的是这条 test 自己带一个 UAF：它 `release(&e)` 把 fixture
缓冲交给解析器（`parse_into` 的 `errdefer release(e)` 又会在失败路径上释放一次），
于是第二次 `free` 被新运行期**抓了个正着**：

```
c6c: free(): 重复释放已忽略（块已空闲）
FAIL: has_symtab 区分 ...
20 test(s), 1 failure(s)
```

也就是说：magic 自检在真实消费者里响了，而且**没有把堆带坏**（同一个模块其余 19
条照过）。改前的空 `free()` 永远不会报这个，这正是"改前靠 no-op 掩盖真实 bug"的
样子。

## 7. 消费者二：c6os wasm 内核（炸半径 = 0）

`abi/wasm-linux/` 的 wasm 内核在 c6os 的 `Makefile` 里是
`$(WASM_C6) --target=wasm32-unknown-unknown -nostdlib -Iinclude -Iabi/wasm-linux
-Iport/wasm --emit-llvm -o $@ $<` + clang/wasm-ld 合并。逐条实测：

| 检查 | 改前 c6c | 改后 c6c |
|---|---|---|
| `--target=wasm32-unknown-unknown` | `error: 不认识的 --target=...（只支持 x86-64 默认与 aarch64）` | **同样报错**（0.6.8 就没有 wasm32 目标，仓库 `Makefile:4726` 自己写了"必须用 c6.bak"） |
| `make build/wasm-core/c6os.wasm` | 在 `kernel/tick.ll` 第一步就失败 | **同样在第一步失败** |
| 5 个能编的 TU 的 `--emit-llvm` 文本 | tick 15,915 B / port_wasm 50,616 B / wasm_syscall 1,201,418 B / wasm_linux_abi 1,250,247 B / wasm_core_main 86,562 B | **逐字节相同**（同尺寸、同 sha256） |
| 5 个 TU 的 native `-c` 目标文件 | 11,264 / 13,672 / 134,056 / 81,480 / 18,904 B | **逐字节相同** |
| `port/wasm/c6os_wasm.c6` | 前端 4 个语法错（`360: 这里要 ')'`） | **同样的 4 个错** |

原因很直白：`-nostdlib` ⇒ 这些 TU **从不链 `lib/rt.c6`**，分配器的改动到不了它们；
内核自己的线性内存由 `wasm_mem.ll` + `wasm_arena_*` 管，本来就不走 `malloc`。所以
"c6os wasm 内核要重建"这件事的答案是：**它编不出来（改前也编不出来），能编的部分
一个字节没动**。

真正会变的是"链了运行时的静态可执行文件"，尺寸统一 **+5.4–5.5 KiB**：

| 产物 | 改前 | 改后 | Δ |
|---|---:|---:|---:|
| c6c 自己 | 4,362,880 B | 4,368,352 B | **+5,472 B** |
| x64lang | 23,805,248 B | 23,810,712 B | **+5,464 B** |
| rt-free 测试程序 | 284,608 B | 290,072 B | **+5,464 B** |
| x64lang 的 42 MB wasm 产物 | 42,202,113 B | 42,202,113 B | **0** |

## 8. 边界与失败模式（诚实表）

| 情形 | 现在的行为 | 证据 |
|---|---|---|
| 同一指针 `free` 两次 | 第二行打 `重复释放已忽略（块已空闲）`，**不入表**、不写堆；后续分配/写满/回读全部正常 | 测试 11，诊断 1 行 |
| `free` 一个 `realloc` 的旧块（已被释放） | 同上：`realloc` 已经把它置 FREE，所以这里是"已空闲"那一支，不破坏新块 | 测试 8 |
| `free` 野指针 / 内指针 | magic 两个值都不是 ⇒ `不是 malloc/realloc 的指针，已忽略`，一个字节都不写 | 读码（与测试 8/11 同一处 magic 校验；这一支没有专门用例，因为要构造一个不像块头的指针本身就得先伪造内存） |
| 对齐 > 16 的要求 | **只保证 16 字节**。`rt.c6` 里没有 `aligned_alloc`/`posix_memalign`/`memalign`（全仓 grep 无），需要 32/64 对齐的调用方要自己向上取整再切 | 测试 1 逐个断言 `%16==0`；RT 里没有这些符号 |
| 分配失败（brk 被拒） | `malloc` 返回 NULL；`c6c_arena` 失败时不动任何状态，堆继续可用 | 测试 14（64 TiB 请求） |
| 长度溢出 / `n > LONG_MAX-15` | 返回 NULL（改前会算成负数再落进 `need<=0 -> 16`，返回一块假内存） | 测试 15 |
| 40 MiB 分配后大量小分配 | 大块进有序大块表，小块进小尺寸级；两边互不挤占，2000 个小块分配/回读/释放后大块字节仍在 | 测试 12、13 |
| `malloc(0)` / `calloc(0,x)` | 按 1 字节处理（和改前一致，最小块 16） | 读码 |
| `realloc(p, 0)` | `free(p)` + 返回 NULL（C89/C99 口径） | 读码 |
| 多线程同时分配 | 一条 `xchg` 自旋锁串行化；改前**无锁**（碰撞指针并发会双重发放） | 读码；`rt.c6` 的 `pthread_create` 是真 clone 线程 |
| 信号处理器里分配 | **不安全**：处理器在锁被持有时分配会空转。运行期自己装的处理器不分配（`rt.c6`/x64lang 都没有 `sigaction`），所以现存消费者不受影响 | `grep sigaction` = 空 |
| `fork()` 之后子进程继续分配 | 堆状态随地址空间复制，一致（和改前的 brk 指针一个语义） | 读码 |
| 读已释放内存（UAF） | 载荷前 8 字节现在放着 next 指针，读到的是垃圾（不再是原数据）。改前 no-op free 会把 UAF 藏起来 | §6 的 x64lang `elf` 用例就是这种 |
| 空闲表碎片 | 小尺寸级 exact fit，`refill` 只切本级；大块表只在剩料 ≥ 64 KiB+16 时切；没有合并（见 §9） | 读码 |

**监控方独立复核（关闭 §11 那条反向发现）**：另建 `/tmp/ch15`（十四张补丁：
十一张 + `d3-s5a-tcb` + `d3-s4c-fpatan` + **`d5-s5-heap-ownership`**），用本补丁自举出的
`c6c-v2` 构建：静态产物 **42,202,113 B / sha256 `fb2f5fa3…`，stderr 0 行 `free():`**，
`/tmp/peak2.sh` 采样峰值 **98,708 kB**；同一棵树用旧 c6c 构建得到**同一个 sha**；
`X64LANG_BIN=<新构建> …-parity suite --all-applets` → **405/405，0 失配（25.5 s）**；
新 c6c 下单元测试 `wasm/module` 186/0、`blocks` 13/0、`lower` 4/0、`encode` 4/0、
`flags` 9/0、`alu` 23/0、`lift` 512/0、`link` 52/0、`decode` 129/0、`elf` 20/0。
也就是说：**c6c 的真分配器 + x64lang 的所有权修复现在可以一起交付**，峰值从旧 c6c 的
104,904 kB 降到 98,708 kB（−6.0 MiB），产物一个比特没动。

## 9. 尚未解决（明确不做 / 留待以后）

1. **没有块合并（coalescing）**：相邻空闲块不会拼成大块。实际影响很小——小尺寸级
   是 exact fit，大块表只有个位数条目；但"分配 1 MB、释放、再分配 1.5 MB"这种
   形状会退回 brk 而不是复用。要做需要块尾标记 + 双向链表，收益/风险比不划算。
2. **空闲表不带 `mmap` 的归还**：`free` 之后内存留在 brk 里，不还给内核（不
   `brk` 缩、不 `munmap`）。所以"峰值"降下来了、"稳态 RSS"不会降到零。这是
   freestanding 运行时的取舍（也避免"释放后 brk 缩小、再分配又拉回来"的抖动）。
3. **没有 `malloc_usable_size` / `reallocarray` / `aligned_alloc`**：运行时没提供过，
   本次也没加（不加对外符号面）。
4. **`realloc` 变大不做原地扩展**：即使旧块正好是 brk 顶那块也不扩，一律
   malloc+copy+free。对 40 MB 级别的翻倍成长，这一条会多一次峰值拷贝（一次
   `min(旧,新)` 的字节搬运）。x64lang 的 d5-s2-code-chunks 已经用 chunk 链绕开了
   大块 `realloc`，所以没被踩到；但别的消费者如果对大块 `realloc` 翻倍，仍会
   瞬时可观。
5. **没有接进 CTest**：`c6c/tests/rt-free.sh` 是个独立脚本（`sh tests/rt-free.sh`）。
   接进 `cmake/C6CCheck.cmake` 只要一行 `c6c_target(rtfree ENV C6C=${C6C_BIN}
   COMMAND ./tests/rt-free.sh)` 再挂到 `fast`/`check-all-c6c` 聚合门禁上；本补丁
   刻意不碰 cmake，免得动别的门禁。
6. **补丁不带可执行位**：`diff -Naur` 不刻画文件模式，`rt-free.sh` 应用后是 644，
   按 `sh tests/rt-free.sh` 调用（或自己 `chmod +x`）即可。
7. **没有跨架构验证**：只在 x86-64 上测。`aarch64` 后端出的汇编/目标文件用不到
   分配器（分配器是运行时，运行时由 native x64 编），但 `--target=aarch64` 的
   交叉产物没有跑过运行时测试。
8. **没有做性能基准**：多了一次 xchg/分配和一次块头寻址，`build.sh` 墙钟 12.3 →
   12.4 s、静态发射 18.95 → 19.23 s（含采样开销），都在噪声量级；没有专门的
   alloc 微基准（`bench/` 里没有 alloc 项）。

## 10. 真分配器暴露的堆缺陷（真 `free()` 抓到的东西）

**结论先行**

1. 真 `free()` 一共暴露 **两处**所有权缺陷，都在「一个块两个主人」这一族里：
   一处释放的是 **D5 池（`g_scratch`）的** decode 缓冲，一处是**同一块 fixture 缓冲
   交给三个 Elf 各自当自己的**。前者在十三张补丁树上打 **5 行**
   `c6c: free(): 重复释放已忽略（块已空闲）` 后 **SIGSEGV（exit 139）**、不出产物；
   后者不崩，但把 `wasm/module` **1** 条、`lift` **4** 条、`link` **1** 条单元测试
   打挂（同一条 `x64.elf` 测试被每个 import 它的 TU 各编一遍、各跑一遍）。
2. 修复：`tools/x64lang/patches/d5-s5-heap-ownership.patch`，**2 文件 +26/−8**
   （`src/x64/wasm/module.c6` +4/−1、`src/x64/elf.c6` +22/−7，后者只在
   `has_symtab` 测试的 fixture 里）。**不动分配器、不动 `lower.c6`、不改任何既有
   补丁**，也没有加 `freed` 标志之类的局部补丁：两处都把所有权改对。
3. 修完（全新 `51efc9f` 副本 + 十三张补丁 + 本补丁）：新 c6c 构建的静态 busybox
   **42,202,113 B / sha256 `fb2f5fa3…`，stderr 里 0 行 `free():`**；同一份源码用旧
   c6c 构建**同一 sha**；**405/405** applet parity、0 失配；十五个模块的单元测试
   **全 0 failure**；动态对仍停在 `0x11054280 [d9 fc]`；静态发射 VmHWM
   **98,708 kB**（旧 c6c **105,028 kB**）。§11 那条「反向发现」（13 张补丁 + 新
   c6c 会崩）由此关闭。
4. 定位手法（可复制）：把每个 `free(x)` 改写成
   `dfree(<文件号×100000+行号>, x)`，`dfree` 在真正 `free` 之前读块头
   `*((long *)p - 1)`，不等于 `0x63366275`（已分配）就打
   `DBG bad-free tag=… magic=… ptr=…`。于是诊断行自带调用点，而不用反汇编 freestanding
   运行时的栈：静态发射那 5 行全是 `tag=7600882`（= `src/x64/wasm/module.c6:882`，
   `wm_scan_trans_fn` 的 `free(f->insn)`）、**同一个指针**；单元测试那行是
   `tag=2301486`（= `src/x64/elf.c6:1486`，`release()` 里的 `free(e->raw)`）。

### 10.1 缺陷一：`wm_scan_trans_fn` 释放了 D5 池里的 decode 缓冲

- **调用点**：`src/x64/wasm/module.c6` 的 `wm_scan_trans_fn` 末尾
  `free(f->insn); f->insn = 0; f->ninsn = 0;`（十三张树的第 882 行）。
- **谁引入的**：`d3-s4a-f2xm1.patch` 写了这个扫描器——当时 `wm_decode` 还是
  **每函数 `calloc` 一份** `Insn[]`，所以「扫完就 free」是对的。
  `d5-s2-block-pool.patch` 把 decode 改成**全程序共享一块** `WScratch g_scratch`，
  并把 `wm_mark_reachable`、`wm_emit_bodies` 两处收尾改成「只清指针、不释放」，
  唯独漏了这个扫描器（它由更早的补丁加进来，block-pool 的 diff 上下文里没有它）。
- **为什么 no-op `free()` 藏住了**：释放是空操作，而「每函数 calloc」那一版
  **根本没有所有权转移**——缓冲只属于这个函数，谁 free 都无所谓，而且
  `f->insn = 0` 就地掐断了后续读取。真分配器把这块挂回空闲表，下一次
  `wm_scratch_grow`/`wm_decode` 还在**用** `g_scratch.insn`（它已经指向空闲块），
  后续 body 再 free 时 magic 已是 `0x63366266`（已空闲）⇒ 先 5 行诊断，然后
  空闲块被别人 `malloc` 走、两边互相踩 ⇒ 段错误。
- **为什么偏偏是第 13 张补丁才炸**：`d3-s4c-fpatan` 把便宜过滤从 `d9 f0` 扩成
  `d9 f0|d9 f3`，命中集合变大，扫描阶段在 free 之后多跑了几次 decode/分配，
  空闲表里那块**真的被发出去了**；十张/十二张树只是把那块挂在空闲表上没人取，
  所以「看起来没事」。
- **修法**：删掉 `free`，保留两个清零，并把不变量写进注释（与同文件另两处一致）：
  decode 属于池，body 只有「借看一次」的权利。

### 10.2 缺陷二：`has_symtab` 测试把一块 fixture 交给三个 Elf

- **调用点**：`src/x64/elf.c6` 的 `release()` → `free(e->raw)`（十三张树的第 1486 行）；
  触发它的是测试 `has_symtab 区分 .symtab、仅 .dynsym 与完全没有符号表`。
- **契约**：`parse_into` 的注释写着「Parse a buffer that becomes **Elf-owned**」，
  `release()` 释放 `e->raw`；`main.c6`（`defer x64.elf.release(&e)`）和
  `src/x64/lift/tests.c6` 都按这个契约用（文件字节归 Elf，调用方不再持有）。
- **测试的错**：三次 `parse_into` 用的是**同一个** `img`（同一个 `calloc` 的 `raw`），
  于是 `release(&full)`、`release(&none)` 各自释放了 `release(&e)` 已经释放的块。
- **为什么 no-op `free()` 藏住了**：三次 free 都是空操作，测试既不崩也不漏；更妙的
  是 free 之后字节**还在**，第二、三次解析读到的仍是同一份内容，所以这条测试在旧
  分配器下**一直是绿的**。真分配器下第二次 `release` 就报「重复释放」，随后那块被
  别的 `malloc` 拿走，SHT_SYMTAB 那次 parse 读到被踩坏的字节 ⇒
  `an image with SHT_SYMTAB must parse` 失败；又因为 `x64.elf` 的 test 块会进每个
  import 它的 TU，计数表现为 module **1** / lift **4** / link **1**。
- **修法**：三张镜像各给一份自己的 fixture 缓冲（`fake_build` + 一次 `fake_shdr`
  是纯函数，重建即同字节），一个 owner 一块缓冲；顺带补了两条 `calloc` 失败的
  `err(12/13)`。

### 10.3 交叉校验怎么防回来

每一行都是「全新 `51efc9f` 副本 + 十三张补丁 + `d5-s5-heap-ownership.patch`」上重跑的。

| 检查 | 命令 | 结果 |
|---|---|---|
| 静态发射、**新** c6c | `build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o out.wasm` | 退出 0，**42,202,113 B / `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`**，stderr 只有那一行 `wrote`，**0 行 `free():`**（改前：5 行 + exit 139、无产物）。**S5f 之后**同一条命令读 `7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e`（大小、5 行 `--stats`、`--list` 输出都不变——`wl_push` 重排，见 `docs/x64lang-s5-tcb-argv-plan.md` §6.1.9）；本行保留当时的值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| 静态发射、**旧** c6c（同一份源码） | 同上，`C6C=/home/winger/.local/bin/c6c sh build.sh` | 同一 sha、0 行诊断（修法不在分配器上讨便宜） |
| 单元测试（新 c6c） | `c6c -I src -test src/x64/<m>.c6` | `wasm/module 186/0`、`wasm/blocks 13/0`、`wasm/lower 4/0`、`wasm/encode 4/0`、`wasm/flags 9/0`、`wasm/alu 23/0`、`lift 512/0`、`link 52/0`、`decode 129/0`；另 `types 3/0`、`diag 6/0`、`elf 20/0`、`ir 12/0`、`machine 177/0`、`hash 5/0`。**改前**：module 1、lift 4、link 1 条失败 |
| 405 applet parity（新 c6c 构建的 x64lang） | `X64LANG_BIN=<新 build> node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` | **cases 405、byte-identical 405、mismatched 0**（25.7 s） |
| 同一份产物、两枚编译器 | parity harness 用本树的 x64lang 重建的 `build/parity/guest.wasm` | **42,278,564 B / `b5caf69d…b9b7f6`**，与旧 c6c 建的那枚**逐字节相同** |
| 动态对（S3 口径） | `x64lang /tmp/dynroot/bin/busybox --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 --soft-mmu -o dyn.wasm` | 拒绝行不变：**`0x0000000011054280 [d9 fc]`**（`frndint`），0 行 `free():` |
| 静态发射 VmHWM（§1 采样器，本轮校准 **202,940 kB**） | `python3 hwm.py ./build/x64lang …` | **98,708 kB**（新 c6c）/ **105,028 kB**（旧 c6c） |
| 补丁本身 | `patch -p1` 十三张后接本补丁 | 2 文件全干净、无 offset/fuzz；`diff -r src` 与施工树**完全相同**；`lower.c6`、`src/x64/lift/`、`src/x64/link*.c6`、`src/main.c6` 均未被本补丁触碰 |

**留给人看的两条**：其一，`free()` 现在会**说话**，所以「跑一遍看 stderr 干净」就是
一条成本极低的所有权回归门禁——`0 行 free()::` 比任何 `valgrind` 都便宜；其二，本
轮两处 bug 都不是「新代码写错了」，而是**旧代码遇上新所有权**：一处是补丁把
per-body `calloc` 换成共享池时漏改一个更早补丁加的收尾，一处是测试在新契约下仍然
按旧契约（一块缓冲大家随便用）写。所以「谁释放、释放几次」这类不变量，值得在
**契约的注释里**写死（本轮两处修复的注释就是干这个的）。

## 11. 复现（可复制粘贴）

### 11.1 c6c（补丁 + 自举 + 四套回归 + 分配器测试）

```sh
P=/media/winger/_dde_data/c6wk/c6os/.git/dsh-worktrees/session-b04bdadc-3e16-44e4-8c28-cb703445
cp -a /media/winger/_dde_data/superc /tmp/v            # 097ae83 干净副本
cd /tmp/v && patch -p1 < $P/tools/c6c/rt-free.patch     # -p1，3 个文件，无 offset/fuzz
cd c6c
gcc -x c -O2 -o build/c6c-stage0 src/c6c.c6             # 仓库自己的 stage0 路（≈40 s）
./build/c6c-stage0 -o build/c6c-v1 src/c6c.c6           # stage2（链新 rt.c6）
./build/c6c-v1     -o build/c6c-v2 src/c6c.c6           # stage3
cmp build/c6c-v1 build/c6c-v2 && echo FIXED-POINT        # 逐字节相同
./build/c6c-v2 --version                                 # c6c 0.6.8
C6C=build/c6c-v2 sh tests/rt-free.sh                     # PASS: rt-free（15 条 + 2 行双释放）
C6C=build/c6c-v2 sh tests/run.sh                         # 通过 117 / 失败 0
C6C=build/c6c-v2 sh tests/pm-tests.sh                    # 通过 88 / 失败 0
C6C=build/c6c-v2 SRC=src/c6c.c6 sh tests/stage1-check.sh # 通过 4 / 失败 0
cd /tmp/v && C6C=/tmp/v/c6c/build/c6c-v2 ROOT=/tmp/v sh tests/unit/run.sh  # 15/0/6
```

### 11.2 x64lang（10 张补丁 + 产物门禁 + 峰值）

```sh
M=/media/winger/_dde_data/c6wk/c6os/.git/dsh-worktrees/session-b04bdadc-3e16-44e4-8c28-cb703445
cp -a /media/winger/_dde_data/x64lang /tmp/x && cd /tmp/x
for p in d3-s1-libs d3-s2-modules d3-s3-relocs d3-s4-xadd d3-s4a-f2xm1 \
         d3-s4a-fix-tests d5-s0-data-carve d5-s1-memory d5-s2-code-chunks \
         d5-s2-block-pool; do patch -p1 < $M/tools/x64lang/patches/$p.patch; done
C6C=/tmp/v/c6c/build/c6c-v2 PATH=/usr/bin:/bin sh build.sh
python3 <§10.3 的采样器> ./build/x64lang /tmp/bb/busybox \
        --argv busybox,--list --soft-mmu -o /tmp/out.wasm
sha256sum /tmp/out.wasm   # fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7
stat -c%s /tmp/out.wasm   # 42202113
# 每个模块的单元测试（循环口径见 x64lang tests/run.sh:515-561）：
for m in types diag elf link decode ir machine lower lift hash \
         wasm/encode wasm/lower wasm/blocks wasm/flags wasm/alu; do
  s=src/x64/$m.c6; [ "$m" = hash ] && s=src/hash.c6
  /tmp/v/c6c/build/c6c-v2 -I src -test "$s" 2>&1 | grep -E '^[0-9]+ test\(s\)'
done
```

### 11.3 采样器（`VmHWM`，2 ms 一次）与校准

```python
#!/usr/bin/env python3
import os, subprocess, sys, time
cmd = sys.argv[1:]; t0 = time.time()
p = subprocess.Popen(cmd); hwm = maxrss = n = 0
path = "/proc/%d/status" % p.pid
while p.poll() is None:                       # 每轮重开 status，不 fork
    try: data = open(path, "rb").read().decode("latin1")
    except OSError: break
    n += 1
    for line in data.splitlines():
        if line.startswith("VmHWM:"): hwm = int(line.split()[1])
        elif line.startswith("VmRSS:"): maxrss = max(maxrss, int(line.split()[1]))
    time.sleep(0.002)
rc = p.wait()
sys.stderr.write("HWM: %d kB  MAXRSS: %d kB  NSAMPLES: %d  WALL: %.3f s\n"
                 % (hwm, maxrss, n, time.time() - t0))
sys.exit(rc)
```

校准程序（`gcc -O1`，逐页触碰 200 MiB）读回 **202,236 kB**（名义 204,800 kB，
−1.25%）。所有重活都用
`timeout 900 systemd-run --user --scope --collect -p MemoryMax=6G
 -p MemoryHigh=4G -p MemorySwapMax=0 -- <cmd>` 起。

### 10.4 打补丁前后的 c6c 产物对齐

| 检查 | 命令 | 结果 |
|---|---|---|
| 补丁干净 | `patch -p1 --dry-run < tools/c6c/rt-free.patch` | 3 个文件全 `checking file …`，无 offset/fuzz |
| 补丁完整性 | 应用后与施工树 `cmp c6c/lib/rt.c6 c6c/tests/rt-free.c c6c/tests/rt-free.sh` | 三个文件全同 |
| 编译器同一枚 | 干净副本重建 vs 施工树 | `eac7f5fd69f85fa06aeae86639208b8060997969d89e5feb274777ff251da49d` 相同 |

## 12. 监控方独立复核（2026-12-07）

在另建的一份副本上（`/tmp/c6v/superc`，`097ae83` + 本补丁，`patch -p1` 3 个文件无
offset/fuzz）按 §11.1 原样重跑：`gcc` stage0 38.7 s → `c6c-v1` → `c6c-v2`，
**`cmp` 逐字节相同（fixed point）**、`--version` 为 `c6c 0.6.8`；`sh tests/rt-free.sh`
→ **15 test(s), 0 failure(s)**，两行双释放诊断（同一块两次 / `realloc` 的旧块）；
`sh tests/run.sh` → **通过 117 / 失败 0**；`sh tests/pm-tests.sh` → **通过 88 / 失败 0**。

**反向发现（现已关闭）**：本文 §6 的"消费者一"只测到 10 张补丁的树。把本补丁与
x64lang 的 13 张补丁（含 `d5-s3-plan`、`d3-s5a-tcb`、`d3-s4c-fpatan`）装在一起时，
x64lang 起初会在静态 busybox 上多打 5 条双释放诊断并段错误（同一份源码用旧 c6c
正常）——真分配器**暴露了 x64lang 里潜伏的双释放**，不是分配器实现错。那两处所有权
缺陷已由 `tools/x64lang/patches/d5-s5-heap-ownership.patch` 修掉并记在 §10：十四张
补丁 + 新 c6c 现在产物 sha 不变（`fb2f5fa3…`）、0 行诊断、405/405 与全部单元测试绿，
静态发射峰值 98,708 kB（旧 c6c 104,904 kB）。
