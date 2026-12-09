# x64lang patch chain — order, pinned outputs, verification

本文件只记"怎么把这堆补丁变成一棵能验的树",目标是任何人照着跑都能得到同一串数字。
补丁本体在 `tools/x64lang/patches/`,每个补丁的**为什么**写在
`docs/x64lang-direct-d3-plan.md`(D3/D5)、`docs/x64lang-s5-tcb-argv-plan.md`(S5)、
`docs/c6c-runtime-free.md`(c6c 分配器)里,这里不重复。

## 1. 应用顺序（`patch -p1`，严格按此序）

从 lifter `main` `51efc9f` 的全新副本开始：

```
d3-s1-libs            d3-s2-modules         d3-s3-relocs
d3-s4-xadd            d3-s4a-f2xm1          d3-s4a-fix-tests
d5-s0-data-carve      d5-s1-memory          d5-s2-code-chunks
d5-s2-block-pool      d5-s3-plan            d3-s5a-tcb
d3-s4c-fpatan         d5-s5-heap-ownership  d3-s4a2-frndint
d3-s5b-lea-reach      d3-s5c-loader-seed    d3-s5d-relative-reach
d3-s5e-tcb-rest       d3-s4b-fyl2x          d3-s5f-push-mem
d3-s4a2-exact         d3-s5g-cmov-width     d3-s4b2-fyl2xp1-singular
d3-s5f-value-names    d3-s5f2-setjmp-continuation
d3-s6-ifunc-irelative d3-s6b-unbounded-modules
d3-s6a-vex-jrcxz      d3-s6c-fences          d3-s6d-fxsave-mxcsr
d3-s6e-misc-opcodes   d3-s6f-block-boundaries d3-s6g-long-names
d3-s6h-needed-limit   d3-s6i-reloc-budget
d3-s6j-dt-symbolic    d3-s6k-data-only-dso
d3-s6l-insn-cap       d3-s6m-zero-length    d3-s6n-stripped-bounds
d3-s6o-trap-reason-9
d3-s6p-fpu-control-bit6
d3-s6q-test-assertions
```

**这 44 片是一条链**（第 41 片 `d3-s6n-stripped-bounds`、第 42 片 `d3-s6o-trap-reason-9`、第 43 片 `d3-s6p-fpu-control-bit6`、第 44 片 `d3-s6q-test-assertions`）；`patches/` 目录里另有 27 个更早的补丁（`tls.patch`、
`signal-engine.patch`、`smp-threads.patch` 等），它们属于别的基线、**不在本链**，
不要按文件名排序一股脑地贴。

顺序不是审美：`d3-s4a-fix-tests` 依赖 `d3-s4a-f2xm1` 已经让 `d9 f0` 可 lift；
`d3-s5f-push-mem` 必须在 `d3-s4b-fyl2x` 之后（两者都在 `lower.c6`，且 S5f 是
`wl_push` 的语义修复，晚落能让 `--survey` 与语料对照更干净）；`d3-s4a2-exact` 原本
是对着更早的树写的，与 `d3-s4b-fyl2x` 有 7/10 hunk 文本重叠（加法式），已重构成
在 `d3-s5f-push-mem` **之后**干净应用的形式——它必须留在这个位置。新增补丁一律
**追加在末尾**，并在这里加一行，不要插队。

`d3-s5g-cmov-width` 曾在这个位置排队，已落库并进链；`d3-s4b2-fyl2xp1-singular`
（`xb_fyl2xp1` 的 `x = -1` 奇异分支，语料第 847 行）也已按"追加"规则续在它之后，
成为本链第 24 片——它**对静态产物不可见**（静态 busybox 里 0 个 `fyl2xp1` 站点，
静态 sha 不变），能证明它的只有动态真实对与 876 行语料，见 §3 的注。

第 25 片是 `d3-s5f-value-names`（S5f 的值命名发射，`module.c6` 的可达性走查 +
`tests/run.sh` 的 `M2 L15`）：它接在 `d3-s4b2-fyl2xp1-singular` 之后零 offset、零 fuzz
应用，碰的是多模块的可达性判定，与 `lower.c6` 上的 `d3-s5f-push-mem`/`d3-s4b-fyl2x`/
`d3-s4b2-fyl2xp1-singular` 都不相交。它**只动多模块**：静态单模块走查在
`wm_nmod(img) <= 1` 直接返回，静态产物/静态 `--stats`/`--list` 一个字节不变。

第 26 片是 `d3-s5f2-setjmp-continuation`（S5f2：GOT 槽后面的 setjmp 续点，见
`docs/x64lang-direct-d3-plan.md` 9f.5），同样零 offset、零 fuzz，碰 `src/x64/lift/scan.c6`
（新规则 `lf_setjmp_slot`）、`src/x64/wasm/blocks.c6`（间接调用之后的续点守卫）与
`tests/run.sh`（`M2 L16`）+ 三个新 fixture；`module.c6`/`lower.c6` 一行不动。它与第 25 片
的分界很清楚：25 片**加体**（可达性 `3860 → 4159`），26 片**只命名块**（可达性一位不动，
`reachable 4159 / plan 4192 / direct_functions 4159` 前后相同）。代价是那个守卫，所以
**静态单模块产物这一片动了**（`+11,474 B`），见 §3。

第 27 片是 `d3-s6-ifunc-irelative`（S6：IRELATIVE 槽由它的解析器在 guest 里跑出来，
见 `docs/x64lang-direct-d3-plan.md` 9f.6），同样零 offset、零 fuzz（`patch -p1 -F0`
十份文件全部干净应用，重出的树与原树逐字节相同），碰 `src/x64/lift/driver.c6`、
`initfini.c6`、`relocs.c6`、`dispatch.c6`、`src/main.c6`、`src/x64/wasm/module.c6`、
`lower.c6`、`blocks.c6`、`tests/fixtures/ifunc.c`、`tests/run.sh`（`M2 L17`）。
它与前 26 片的分界：**只对带 IRELATIVE 行的程序发字节**。真实对（alpine busybox+musl）
里 0 行 IRELATIVE，产物与第 26 片逐字节相同；静态 busybox 也是 0 行，所以
**静态单模块产物这一片一位没动**（`42,215,441` B / `43f6c48a…`），见 §3。

第 28 片是 `d3-s6b-unbounded-modules`（S6b：模块/窗口几何随闭包走，见
`docs/x64lang-direct-d3-plan.md` 9f.8），同样零 offset、零 fuzz，碰 12 个文件：
`src/x64/link.c6`、`src/x64/link/deps.c6`、`src/x64/link/tls.c6`、
`src/x64/link/tests.c6`、`src/x64/lift/addr.c6`、`src/x64/lift/relocs.c6`、
`src/x64/elf.c6`、`src/x64/machine.c6`、`src/x64/wasm/module.c6`、
`src/x64/wasm/lower.c6`、`src/main.c6`、`tests/run.sh`（`M2 L18`）。它把
`MODULE_MAX` 从 16 抬到 64、`IMAGE_MAX`/`MAX_BLOB` 从 16 MiB 抬到 256 MiB，并让
`link_assign_bases` 的光标跟着每个镜像自己的跨度走（TLS 窗口在模块越过 0x20000000 时上移）。
它与前 27 片的分界：**所有镜像 ≤16 MiB 的闭包落在逐字节相同的基址上**，所以静态单模块
产物（`42,215,441` B / `43f6c48a…`）与 alpine 真实对（`--list` 2,031 B、`echo hello` 6 B）
一位不动；只有"第 17 个模块"和">16 MiB 的镜像"这两件事从拒绝变成可用。这一片的另一半
（resolver/loader/adapter 的 64 模块、256 MiB/模块、2 GiB 闭包与 4,096×65 槽表）在
c6os 树的 `tools/x64-docker-dynamic.mjs`、`tools/x64-docker-guest.mjs`、
`tools/x64lang-install.mjs`、`web/x64-alpine/web/adapter.mjs` 里，不在本补丁内。

第 29 片是 `d3-s6a-vex-jrcxz`（S6a：VEX 前缀与 `jrcxz` 在 direct 后端，见
`docs/x64lang-direct-d3-plan.md` 9f.7），零 offset、零 fuzz 接在
`d3-s6b-unbounded-modules` 之后，碰 10 个文件（2 个新增）：`src/x64/decode/vex.c6`、
`src/x64/decode.c6`、`src/x64/decode/sse.c6`、`src/x64/decode/tests.c6`、
`src/x64/lower/sse.c6`、`src/x64/wasm/module.c6`、`src/x64/wasm/lower.c6`、
`src/x64/wasm/blocks.c6`、`tests/fixtures/vex128.c`、`tests/run.sh`。
名字里的 `s6a` 是它起手时的编号：它原本排在 S6 之后（27 片树），施工期间 S6b 落库，
按上面的"追加在末尾"规则它现在排第 29——两种顺序合出来的树逐字节相同，补丁本体的
上下文是 S6b 之后那版（先 S6a 再 S6b 也能应用，只是 S6b 那边的 `lower.c6`/`run.sh`
会带 27 / 12 行 offset，所以链序按本表走）。
它与前 28 片的分界：**只对含 VEX/EVEX 形或 `e3` 的体发字节**。静态 busybox 四组旗标
（plain / `--soft-mmu` / `--lift-all` / `--lift-all --soft-mmu`）与第 28 片逐字节相同
（38,923,672 / 42,215,450 / 38,992,934 / 42,291,921 B，sha 分别 `ed80f540…`、
`d1f614f7…`、`b189a9c4…`、`08bb94bc…`）；真实对（alpine busybox+musl）产物
`33,377,167` B / `ffd99df0…`、`--list` 2,031 B、`echo hello` 6 B 也不动。能证明它的
只有新增的 `vex128` fixture（11 条记录、exit 0）与 `decode` 单测（129 → 139）。

第 30 片是 `d3-s6c-fences`（S6c：`lfence`/`mfence`/`sfence` 在 direct 后端，见
`docs/x64lang-direct-d3-plan.md` 9f.9），零 offset、零 fuzz 接在 `d3-s6a-vex-jrcxz`
之后，碰 6 个文件（1 个新增）：`src/x64/wasm/lower.c6`、`src/x64/wasm/module.c6`、
`src/x64/decode/tests.c6`、`tests/fixtures/fencesdirect.c`、`tests/run.sh`、
`docs/semantics.md`。
它与前 29 片的分界：**只对 `0f ae /5,/6,/7` 的 mod=3 发一条显式 wasm `nop`**（不是
`WD_NOP`：fence 是"这条约束由本后端的单线程内存模型提供"，不是"没有指令"；两条后端
只有一个口径，`docs/semantics.md` 2.12.2）。静态 busybox 与 alpine 那一对里 fence 都是
0 处，所以静态四组旗标与真实对的两个产物**逐字节不动**（`42,215,441` B /
`43f6c48a…`；`33,377,167` / `ffd99df0…` 与 `33,377,179` / `74047c88…`，`cmp` 验过）。
能证明它的是新的 `fencesdirect` fixture（9 条记录、exit 0）、`wasm/module` 里
"三条 fence 各发一条显式 nop"的钉子（196 → 199）与 `decode` 单测（139 → 141）；
uya-agent 的 `--lift-all` 从 `0x89b62b [0f ae f8] sfence` 走到
`0x8adf11 [0f ae 44 24 40] x87`（fxsave），`--survey` 的 `refused` 21 → 12。

第 31 片是 `d3-s6d-fxsave-mxcsr`（S6d：`fxsave`/`fxrstor` 与 MXCSR 在 direct 后端，
见 `docs/x64lang-direct-d3-plan.md` 9f.10），零 offset、零 fuzz 接在 `d3-s6c-fences`
之后，碰 7 个文件（1 个新增）：`src/x64/wasm/lower.c6`、`src/x64/decode/sse.c6`、
`src/x64/decode/tests.c6`、`src/x64/wasm/module.c6`、`tests/fixtures/fxsavedirect.c`、
`tests/run.sh`、`docs/semantics.md`。
它与前 30 片的分界：**只对 `0f ae /0,/1` 发字节**，而且发的是架构的 512 字节
FXSAVE 映像本身（cw/sw/缩写标记字/FOP/FIP/FDP/mxcsr/mxcsr_mask/8 个 `ST(i)`/
16 个 `XMM(i)`，416–511 一个字节不动；两条后端只有一个口径，`docs/semantics.md`
2.12.3）。MXCSR 侧**没有**新模型：`ldmxcsr`/`stmxcsr` 与 `WG_MXCSR`/`wl_rc` 在基线树
里就有，这一片只是让映像去用同一个字（§9f.9 的清单把 `/2`/`/3` 写成"没有模型"，
实测不是）。静态 busybox 与 alpine 那一对里 `0f ae /0,/1` 都是 0 处，所以静态四组
旗标与真实对的两个产物**逐字节不动**（`42,215,441` B / `43f6c48a…`；
`33,377,179` / `74047c88…` 与 `33,377,167` / `ffd99df0…`，都与基线构建 `cmp` 过）。
顺带修的一处清单错误与一处**没修**的偏差：`0f ae /4../7` 现在各自按名字拒绝
（不再是共用的 `unsupported 0f ae form`）；`fldcw`/`fldenv` 仍存 `v & 0x1f3f`
（丢 bit 6），试着一并修会让静态钉值 +32 B、真实对 +264 B，所以回退了，记在
§9f.10 里。能证明这一片的是新的 `fxsavedirect` fixture（31 条记录、exit 0，另加
`-DFXS_ALIGN` 一条对齐腿：原生 139 / 提升 132 + reason 6）、`decode` 单测
（141 → 143，`wasm/module` 199 → 201 是同一条 +2 被 import）与 `wasm/module` 里
"子集外指令按地址/字节/名字报"的钉子从 `0f ae 00` 搬到 `0f 31`（`rdtsc`）。
uya-agent 的 `--lift-all` 从 `0x8adf11 [0f ae 44 24 40] x87`（fxsave）走到
`0x8bcd33 [0f 31] rdtsc`，`--survey` 的 `refused` 12 → 11（`x87=1` 消失，剩
`xend`/`rdtsc`/`xabort`/`tzcnt`/`incssp` 各一处）。

第 32 片是 `d3-s6e-misc-opcodes`（S6e：五条单点指令在 direct 后端补齐，见
`docs/x64lang-direct-d3-plan.md` 9f.11），零 offset、零 fuzz 接在 `d3-s6d-fxsave-mxcsr`
之后，碰 11 个文件（3 个新增）：`src/x64/wasm/lower.c6`、`src/x64/wasm/blocks.c6`、
`src/x64/wasm/module.c6`、`src/x64/decode/sse.c6`、`src/x64/decode/tests.c6`、
`tests/direct_host.mjs`、`tests/run.sh`、`tests/fixtures/miscdirect.c`、
`tests/fixtures/miscdirect_tsx.c`、`tests/fixtures/miscdirect_cet.c`、
`docs/semantics.md`。
它与前 31 片的分界：**只给解码器已经建模、下降器还没有的五条指令各写一个下降
行**，而且每一行都是一条**可辩护的语义决定**而不是"接线"：`tzcnt`/`lzcnt` 按操作数
宽度算（零源的结果是宽度，`ZF` 在宽度掩码之后判断——未掩码的零测试会让 16 位
形式的源 1 丢 `ZF`，`tzcnt.c` 的 `tz16.1` 行抓到过）；`rdtsc` **不加新导入**，
走既有的 `linux.syscall(228, CLOCK_MONOTONIC, …)` 取运行时同一个时钟、同一份
`sec*1e9+nsec` 构造与同一个 `now < last → last` 钳制（钳制状态在模块低页
`0x190`/`0x1a0`），宿主时钟服务失败发**新增的** trap 原因号 9「宿主拒绝了这项
服务」（1..8 一位没动）；`xend`/`xtest` 与 `ud2` 同一个 body（reason 3）、
`xabort` 是显式 no-op 行、`xbegin` 写 `EAX = 4` 后无条件下转 fallback——它在块
模型里因此是**单后继终止指令**（新增 `wb_jump_flow`，事务体成为不可达块但仍被
提升，fallback 在别的函数里时按名字拒绝）；`rdssp` 写 0、`incssp` 发一条显式
wasm `nop`（与 fence 同一处理）。两条后端只有一个口径，`docs/semantics.md`
新增 2.28 并在 2.2/2.10/2.14/2.17/2.18 各留一行指过去。静态 busybox 与 alpine
那一对里这五条都是 **0 处**，所以静态四组旗标与真实对的两个产物**逐字节不动**
（`42,215,441` B / `43f6c48a…`；`33,377,167` / `ffd99df0…` 与 `33,377,179` /
`74047c88…`，`cmp` 验过）。能证明这一片的是新的 `miscdirect` fixture（36 条记录、
native 与 direct 逐字节相同、两边 exit 0）、`miscdirect_tsx`（`xend`/`xtest` 两个
leg：退出 132 + reason 3 + `SURVIVED` 那行永不打印）、`miscdirect_cet`（`rdssp`/
`incssp` 契约，7 条记录），以及把 IR 链的 `tzcnt`/`xbegin`/`rdtsclink` 三条腿
也接到 direct 后端上跑——`rdtsclink` 是"速率是构造出来的 1 GHz"在没有 IR 运行时
的 direct 模块上的唯一运行时证明。`decode` 单测 143 不变（`rdtscp` 那条改成钉
具名诊断），`wasm/module` 里"子集外指令按地址/字节/名字报"的钉子从 `0f 31` 搬到
`0f 01 f9`（`rdtscp`）——S6e 之后**解码器建模的指令全部有下降**，
`unsupported_insns` 在语料里恒为 0，剩下的拒绝只有解码器的具名形式拒绝与块模型
的形状拒绝。uya-agent 的 `--survey` `refused` 11 → 6（`xend`/`rdtsc`/`xabort`/
`tzcnt`/`incssp` 五处具名拒绝全部消失），下一道墙变成 `0x8ecab0`
（`_dl_mcount`）的块模型拒绝 `branch target is not an instruction boundary of
this function`——与本片无关，整机提升仍过不去。

第 33 片是 `d3-s6f-block-boundaries`（S6f：跳进 LOCK 前缀之后的字节是真正的
指令边界，见 `docs/x64lang-direct-d3-plan.md` 9f.12），零 offset、零 fuzz 接在
`d3-s6e-misc-opcodes` 之后，碰 3 个文件：`src/x64/wasm/module.c6`、
`tests/direct_host.mjs`、`docs/semantics.md`。
它与前 32 片的分界：**这一片没有动解码器、没有动下降表、也没有动块模型的检查**，
它只回答"什么样的目标算指令起点"。块模型要求每个直接分支目标是本函数线性解码
出来的一条指令起点，而 `_dl_mcount` 的 `74 01`（`je +1`）跳过的正好是
`lock inc [rip+0x424855]` 的 `f0`：两条后继都真的执行（有锁/无锁的同一个 RMW），
所以 `0x8ecbc5` 在硬件上是**指令起点**，不是指令中间。修法是在 direct 后端**自己
的解码**里把跨过目标的那条指令拆成 `[f0]=nop` + `[裸 body]`，指令流仍连续、有序、
总长度不变，边界因此存在。**不在提升器里拆**：`Insn.locked` 在 IR 链里是有语义的
（`docs/semantics.md` 2.7：`lock add/inc/…` 是一条 `atomicrmw … seq_cst`），而
direct 后端跑一个客户 CPU、LOCK 在这里是惰性的（`wl_xadd`/`wl_cmpxchg`/`wl_bit`
的注释早就这么写，`wm_view` 也根本不带 `Insn.locked`）——这条事实属于后端，所以
拆分也属于后端，两个后端共享的指令流一位没动（`lifter_blocks=104517` 不变）。
规则窄而可证：目标必须由直接转移命名、两者之间**每个字节都是 `0xf0`**、从目标
独立解码出的指令必须**正好结束在同一条指令的结束地址**上。`0x66`/`0x67`/`f2`/`f3`/
段前缀仍拒绝（它们有语义），跳进位移/立即数的解同步目标仍按原报文拒绝。
`docs/semantics.md` 新增 2.29，§1 的"jcc 的前缀跳过边界"那条留一行指过去（那条
只覆盖**函数入口**，本片补的是**函数内部**）。静态 busybox 与 alpine 那一对里这个
形状是 **0 处**（musl 不用它），所以静态四组旗标、四行 `--stats` 与真实对的两个
产物**逐字节不动**（`42,215,441` B / `43f6c48a…`；`33,377,167` / `ffd99df0…` 与
`33,377,179` / `74047c88…`，`cmp` 验过）。能证明这一片的是 `wasm/module` 的四条
新用例（201 → 205）：正例把 19 个字节原样发射并与"目标落在 `lock inc` 第一个
字节上"的参照体比较，差必须正好一条指令 + 一个块（4 对 3、块 3 对 2）；两个反例
分别把 `0xf0` 换成 `0x66`、把目标挪进 `disp32`，都必须继续按同一条边界错误拒绝；
第四条钉 `lock inc [m]` 与 `inc [m]` 发射逐字节相同的 body——这条就是拆分合法性的
全部理由。**uya-agent 的整机提升第一次成功**（`95,687,817` B 的 wasm），
`--survey refused 6 → 0`、`blocks` 112,554 → 112,659、`instructions` 760,752 →
761,186、`first_refusal` `0x8ecab0` → `0`；并且它**跑起来了**：
`node tests/direct_host.mjs … --expect-exit 0` → exit 0、stdout
`uya-agent 1.1.0`（16 B，与原生 `uya-agent --version` 逐字节相同）。为此
`tests/direct_host.mjs` 按这个文件自己的口径补了两行宿主系统调用：`readlinkat`
→ `-ENOENT`、`setrlimit` → `0`（两条都不是客户机 trap，是宿主的能力面）。
405/405、docker 29/29 与 guest 130 checks 全不动。

第 34 片是 `d3-s6g-long-names`（S6g：超过 512 字节的符号名，见
`docs/x64lang-direct-d3-plan.md` 9f.13），零 offset、零 fuzz 接在
`d3-s6f-block-boundaries` 之后，碰 8 个文件：`src/x64/elf.c6`、
`src/x64/link.c6`、`src/x64/link/model.c6`、`src/x64/link/relocs.c6`、
`src/x64/link/tests.c6`、`tests/run.sh`，新增 `tests/fixtures/longname.c` 与
`tests/fixtures/longname_dso.c`。
它与前 33 片的分界：**没有动解码器、没有动下降表、没有动块模型，也没有让任何结构体变大**
——它只回答"一个符号名能有多长"。两个不同性质的点：`x64.elf` 的 `NAME_MAX = 512` 是
**扫描上限而不是缓冲区**（`str_at`/`dynstr_at` 返回指向 `Elf.raw` 的指针，不拷贝不截断），
所以它只是从 512 抬到 4096，仍是上限，而且超限时按**名字的实际长度**拒绝（`name of N
bytes at 0x… is longer than NAME_MAX (4096)`，`parse_syms` 也不再把这个理由改写成通用的
`bad symbol name offset`）；`x64.link` 的 `ImportRef.name[96]`/`Copy.name[96]` 才是真的定长
字段，而它们是**数据**——前者原样发成 `@x64_import_name_<i>`，是运行期解析的键，旧
`lk_copy()` 在 95 B 处静默截断等于**改名字**。办法是把定长数组换成精确长度的堆字符串
（前者 owned、`link_release` 释放，后者借 `Symbol` 自己的拼写），行反而小了
（128 → 40、136 → 48 B），所以静态四组旗标、真实对两件与 uya-agent 的 `95,687,817` B
**全部逐字节不动**。node 的 `bad symbol name offset at 0x000000000025832b` 消失，露出来的
第一道墙不是 §9f.8 猜的 `DT_SYMBOLIC` 而是 **`NEEDED_MAX`**（node 自己要 17 个
`DT_NEEDED`，上限 16，`0x34fa2b0`），`DT_SYMBOLIC`（5/20 个模块）、`PT_TLS` 的多模块布局与
版本化符号排在它后面——都留给出片。单元测试 elf 20 → 21、link 53 → 55、`wasm/module`
205 → 206（后两者是同一个导入闭包效应），decode 143 与 lift 512 不变；405/405、
docker 29/29 与 guest 130 checks 全不动。

第 35 片是 `d3-s6h-needed-limit`（S6h：每模块 `DT_NEEDED` 上限就是模块表容量，见
`docs/x64lang-direct-d3-plan.md` 9f.14），零 offset、零 fuzz 接在
`d3-s6g-long-names` 之后，碰 6 个文件：`src/x64/elf.c6`、`src/x64/link.c6`、
`src/x64/link/model.c6`、`src/x64/link/tests.c6`、`src/main.c6`、`tests/run.sh`。
它与前 34 片的分界：**没有动解码器、没有动下降表、没有动块模型，也没有动发射**
——它只回答"一个模块能声明多少个依赖"。`NEEDED_MAX` 不是挑的数：一个解析成功的
`DT_NEEDED` 名字**恰好**往 `x64.link` 的定长 `MODULE_MAX` 表加一行，所以
`NEEDED_MAX == MODULE_MAX == 64`，而这条等式是**绑起来**的而不是互相信任：`x64.link`
带 `_Static_assert((u32)NEEDED_MAX == (u32)MODULE_MAX)`（漂移编译不过；断言住在这一侧
是因为依赖是单向的——`x64.link` import `x64.elf`，反过来不成立），`src/main.c6` 的几何
预检在运行期再查一遍并**打出两个数字**（`x64lang: d3: needed geometry disagrees: …`），
拒绝报文本身也从"没有数字的上限"改成 `more DT_NEEDED entries than NEEDED_MAX (64)`
（`needed_too_many()`，静态缓冲，因为 `err()` 保留指针）——没有数字的报文正是 node 那条
拒绝当时不可行动的原因，和 S6g 给 `NAME_MAX` 加两个数字同一个道理。同一条上限的其它
挂点逐个交代过：`Dynamic.needed[NEEDED_MAX]` 与 `Module.needed`/`needed_names` 跟着常量
走（`Module` 2,408 → **7,208** B、`Linker` 160,848 → **468,048** B，即 `MODULE_MAX = 64`
行共 **+307,200** B；`Elf.dyn.needed` 每 `Elf` 128 → 512 B），`link/model.c6` 的
`k < NEEDED_MAX` 子句现在**可证**就是数组自己的宽度、永不截断，依赖遍历**没有深度界**
可抬（`link/deps.c6` 是在 `queue[MODULE_MAX]` 上的 BFS，界是模块数；
`tools/x64-docker-dynamic.mjs` 的 `MAX_WALK_DEPTH` 是 rootfs **目录**深度、无关、未碰），
resolver 的 `describePlan()` 报的是 `modules: N/64` 与每模块 256 MiB，没有 per-module 的
`DT_NEEDED` 概念。**全部是几何，不是产物**：静态四组旗标 `38,923,663` /
`42,215,441`（`43f6c48a…`）/ `38,992,925` / `42,291,912` B、真实对 `33,377,179`
（`74047c88…`）与 `33,377,167`（`ffd99df0…`）、uya-agent `95,687,817` B / `be1007db…`
全部与第 34 片 `cmp` 逐字节相同。能证明这一片的是 `tests/run.sh` 的 M2 L19：
**一个**模块 17 条 `DT_NEEDED` 的**扇出**形状（L18 是 18 模块闭包、每模块恰好一条，
永远碰不到 per-module 上限）——`readelf -dW` 数出 17、原生 exit 42、
`modules=18 windows=24 plan=18 unsupported_insns=0`、direct 镜像 boot 后 exit 42；
第二个程序 65 条（`NEEDED_MAX + 1`）必须被 `NEEDED_MAX (64)` **按名字**拒绝，绝不静默
截断——以及两条单测（`link` 新增"一个模块 17 条 `DT_NEEDED` 全部保留"，55 → 56；
`elf` 的越界腿改成 `NEEDED_MAX + 1` 条并断言报文**带数字**，期望文本由 `NEEDED_MAX`
现格式化，跟着上限走）。node 的 `NEEDED_MAX` 拒绝消失，露出来的下一道墙是
**`RELOC_MAX`**：`more relocation entries than RELOC_MAX at 0x0000000003486400`，那个地址是
`DT_RELR` 展开后的 slot **#8192**（第 8,193 行），`parse_relocs()` 在 `relr_decode()` 的
计数遍撞上；主程序要 2,287 条 `DT_RELA` + 1 条 `DT_JMPREL` + **57,529** 条 `DT_RELR` =
**59,817** 行，是 `RELOC_MAX = 8192` 的 **7.3 倍**。这也**修正了第 34 片的排序**：
`DT_SYMBOLIC` 在**库**上（5/20 模块），主模块先解析，所以 `RELOC_MAX` 先把整机拦住，
任何库的 `PT_DYNAMIC` 都还没被读——顺序是 `NEEDED_MAX` → `RELOC_MAX` → `DT_SYMBOLIC` →
多模块 `PT_TLS` → 版本化符号，后四道墙**都不在本片修**。单元测试 elf 21、link 55 → 56、
decode 143、lift 512、`wasm/module` 206 全 0 失败；405/405、docker 29/29 与 guest
130 checks 全不动。补丁在全新 `/tmp/v6g` 副本上 `patch -p1 -F0` 干净（6 个文件、零
offset、零 fuzz、无 reject），应用后的 6 个文件与施工树逐字节相同，`rm -rf build &&
sh build.sh` 得 **25,941,416** B / sha256
`d965d91b44cb33ef955eedc9650e675cc553d9ccfe8c3e187ad033288402743f`（与施工树的
`build/x64lang` 逐字节相同）。

第 36 片是 `d3-s6i-reloc-budget`（S6i：重定位行预算说两次——每模块与每闭包，见
`docs/x64lang-direct-d3-plan.md` 9f.15），零 offset、零 fuzz 接在 `d3-s6h-needed-limit`
之后，碰 8 个文件：`src/x64/elf.c6`、`src/x64/link.c6`、`src/x64/link/model.c6`、
`src/x64/link/tests.c6`、`src/main.c6`、`src/x64/lift/initfini.c6`、
`src/x64/lift/relocs.c6`、`tests/run.sh`（后两个只改注释）。它与前 35 片的分界：
**没有动解码器、没有动下降表、没有动块模型、没有动发射**——它只回答"一个模块、一个闭包
能有多少条重定位行"。`RELOC_MAX = 8192` 从来不是挑出来的预算：`parse_relocs()` 按
`nreloc` 精确 `calloc`（40 B/行），所以它一直是**行数**预算，只是 8,192 这个数没人算过；
而 `DT_RELR` 把行数和文件大小解耦（一个 8 字节字是 1 条地址**或** 63 行位图，1 MiB
`.relr.dyn` 最多 8,257,536 行 = 315 MiB），所以"表多大"的上限根本看不见它——node 的
10,632 B `.relr.dyn` 就解出 **57,529** 行。于是数字写成两个并**绑起来**：`x64.elf` 的
`RELOC_MAX = 262144`（每模块 10,485,760 B，没有行的模块 0 B）、`x64.link` 的
`RELOC_TOTAL_MAX = 1048576`（每闭包 40 MiB，在 `link_add_input()` 里对累加和检查，所以
报文能说出是哪个模块、在多少行之上带进来多少行），三处绑定照 S6h 的形状：`x64/link.c6` 的
`_Static_assert(RELOC_TOTAL_MAX == 4 * RELOC_MAX)`、`src/main.c6` 几何预检的运行期同一条
检查（打两个数字）、以及**四个拒绝点全部带数字和行数**（`reloc_too_many()`：
`DT_RELA`/`DT_JMPREL` 的声明数、`DT_RELR` 计数遍、静态 `IRELATIVE` 行、总数）。
**绝不截断**：`DT_RELA` 路径按 `DT_RELASZ` 在读第一行之前拒，`DT_RELR` 路径在**计数遍**
拒，所以 65,568 B 的表声称 262,272 行只花 65 KB 而不是 10 MiB，两条都有单测。同一条上限的
其它挂点逐个交代过：`Elf.nreloc` 是 `u32` 装得下、`src/` 里**没有**任何以 `RELOC_MAX`
为宽度的定长数组（`Elf.relocs` 早就是指针）、`parse_static_irelocs()` 共用同一上限、
提升侧都是 `i < nreloc` 且 `Plan.reloc_rows` 是 `calloc(nrelocs)`、`W_MAX_MODULES`/
`WX_MAX_ROWS` 数的是**窗口**不是重定位行（模块的行落在**它自己窗口**里，所以窗口行数只跟
模块数有关——20,000 行的 fixture 就是 `modules=2 windows=8`，和 2 行的程序一样）、
resolver 的界写的是 64 模块 × 256 MiB 与 2 GiB 总计、没有每模块行数。代价是记账内存：
峰值 88 B/行（`Reloc` 40 + `PlanReloc` 24 + `WReloc` 24），用满闭包预算 `92,274,688` B
（88 MiB）+ 实测 14 B/行的 wrapper，最坏情况从"两个常量相乘隐式界住、无检查"变成"一个被
检查的数字"；实测需求 111,613 行 = 4,264,520 B（闭包预算的 1/9.4），最大单模块 59,817 行
（每模块上限的 1/4.4）。**全部是几何，不是产物**：§3 的每个钉值（静态四组旗标
`38,923,663` / `42,215,441`（`43f6c48a…`）/ `38,992,925` / `42,291,912` B，真实对
`33,377,179`（`74047c88…`）与 `33,377,167`（`ffd99df0…`），uya-agent `95,687,817` B /
`be1007db…`）全部与第 35 片 `cmp` 逐字节相同。能证明这一片的是 `tests/run.sh` 的 M2 L20：
**一个** DSO 20,000 行（旧上限的 2.4 倍），`-z pack-relative-relocs`（319 个字解出 20,000
行，node 的形状）与 `-z nopack-relative-relocs`（20,000 条 `DT_RELA`）两种形状都
`readelf` 数得出、原生 **exit 42**、提升 `relocs=20,002`、产物 `449,884` / `927,237` B、
direct 镜像 boot 后 exit 42——那个 42 是**对 20,000 个互不相同的值求和**，少应用一行就变，
所以是运行期证明而不是计数；闭包侧 **6** 个模块 × 200,000 行 = **1,200,001** 行必须被
`RELOC_TOTAL_MAX (1048576)` 按名字拒绝、**同样的 5 个**（1,000,000 行）必须被接受，
钉的是"线在哪"而不只是"有线"；单测 `elf` 新增两条越界腿（`DT_RELASZ` 声明式与真的解出
262,272 行的 `DT_RELR` 式，都断言报文里有上限数字与行数）、`link` 新增"闭包超过
`RELOC_TOTAL_MAX` 按名字拒绝"（56 → 57）。node 的 `RELOC_MAX` 拒绝消失，露出来的下一道墙是
**`DT_SYMBOLIC`**：`x64lang: …/usr/lib/libcrypto.so.3: DT_SYMBOLIC is not supported (it
changes the symbol lookup order)`——闭包已经解析过 node（59,817 行）与第二大模块
（24,503 行），停在**语义**墙而不是预算上；`DT_SYMBOLIC` 是 20 个模块里的 5 个，之后是
多模块 `PT_TLS` 布局与版本化符号，**都不在本片修**。单元测试 elf 21、link 56 → 57、
decode 143、lift 512、`wasm/module` 206 全 0 失败；405/405、docker 29/29 与 guest
130 checks 全不动。补丁在全新 `/tmp/v6h` 副本（`/tmp/v6j`）上 `patch -p1 -F0` 干净（8 个
文件、零 offset、零 fuzz、无 reject），应用后的 8 个文件与施工树逐字节相同，
`rm -rf build && sh build.sh` 得 **26,000,864** B / sha256
`27dd7bf65aeccbbf02405060b343049be9b06b474069b43947fab072caa5ffac`（与施工树的
`build/x64lang` 逐字节相同）。

第 37 片是 `d3-s6j-dt-symbolic`（S6j：`DT_SYMBOLIC` 链接期建模、运行期那一半按名字
拒绝，见 `docs/x64lang-direct-d3-plan.md` 9f.16），零 offset、零 fuzz 接在
`d3-s6i-reloc-budget` 之后，碰 10 个文件：`src/x64/elf.c6`、`src/x64/link.c6`、
`src/x64/link/model.c6`、`src/x64/link/relocs.c6`、`src/x64/lift.c6`、
`src/x64/link/tests.c6`、`tests/run.sh`，以及 `docs/m2-design.md`、
`docs/m3-design.md`、`docs/semantics.md`（后三个只把"`DT_SYMBOLIC` 直接拒绝"改成
"建模"）。它与前 36 片的分界：**没有动解码器、没有动下降表、没有动块模型，也没有让
任何结构体变大**——`Module` 只多一个 `bool`；发射侧只多一道拒绝闸。它回答的是一个
语义问题：**存在标签时哪一处定义赢，以及哪里答不了**。要紧的是把标签的两半分开：
加载器的重定位解析（"引用方先搜自己"）是**链接期**决定，`x64.link` 自己就是那个
加载器，所以**完全可实现**，而且不必新造路径——预载但不在全局作用域的模块本来就走
`[self] + 全局作用域，self 在前`（`lk_own_global`），标签只是它的第二个触发条件，
`lk_symbol` 里因此只多一个析取项 `if (m->symbolic || !lk_in_scope(lk, mid))`，
`Module.symbolic` 在 `link_add_input()` 里从 `elf->dyn.has_symbolic` 取一次；TLS 引用
（`lk_tls_def → lk_symbol`）与 PLT 桩（`reloc_value → lk_symbol`）自动跟着一致，
而"先搜自己"不等于"只搜自己"，析取项刻意不短路，未定义的名字照样落回全局作用域。
另一半是运行期 `dlsym(RTLD_DEFAULT, name)`：glibc 按**调用者**所在作用域解析，同一个
调用从 libb 内发出得到 libb 自己的 `foo`、从 main 发出得到全局赢家——这是**调用者
相关**的查询，而平表只有 `(name, module)` 两个维度，所以 IR 链的 `@x64_sym_*`
**表达不了**，于是一对 (模块, 符号) 上**按名字拒绝**，而不是按全局序给错答案：
`DT_SYMBOLIC makes dlsym(RTLD_DEFAULT, "<name>") answer with this module's own
definition, but the @x64_sym_* table is caller-blind and answers with the global-scope
winner; that lookup is not reproducible`，拒绝点就在发布那张表的
`lf_emit_globals` 开头（挨着会答错的表），判定是新增的
`x64.link.link_symbolic_conflict()`，导出过滤与 `lf_collect_exports` 完全一致
（`STT_FUNC`/`STT_OBJECT`、已定义、`GLOBAL`/`WEAK`、`STV_DEFAULT`），两序答案处处相同
时返回 0 不拒绝——node 闭包就是这种。直连后端则干脆没有这一半：`grep -rn "x64_sym"
src/x64/wasm/` 是空的，直连工件**不发布符号表**也没有 dlsym 蹦床，能观测到的只有
"每条重定位绑到哪一处定义"，而那一处正是本片实现的部分；何况目标 libc 是 musl，
musl 根本不读 `DT_SYMBOLIC`。**其它拒绝原样保留**：多模块 `PT_TLS` 布局与版本化符号
仍是各自的切片（没碰 `link_assign_tls` 与 `DT_VERSYM` 匹配）。这一片能被**运行期**证明
而不是靠声明：`DT_SYMBOLIC` 是"哪一处赢"的规则，所以夹具让同一名字在两个模块里各定义
一次——liba `foo()=1`、libb `foo()=2` 且 `call_foo()=foo()`、`-la -lb` 让 liba 当全局
赢家、裸 syscall 退出 `foo()*10 + call_foo()`。`ld -Bsymbolic` 造不出这个形状（它顺手
静态绑定，`readelf -rW | grep -w foo` 为空），所以 `tests/run.sh` 的 M2 L21 自己写标签：
从 `readelf -SW` 取 `.dynamic` 的 offset/size，扫 16 字节条目找第一个 tag 为 0 的槽，`dd`
十六个字节进去，补丁因此不带任何硬编码布局。八条断言钉住三件事：**次序真的改了结果**
（原生 untagged **exit 11**、tagged **exit 12**）、**直连工件复现了它**（plain 11 /
tagged 12，与原生同）、**IR 链拒绝而不是答错**（untagged 仍能提升、tagged 按名字拒绝
并打出那行报文）。单测同一件事更便宜：`link DT_SYMBOLIC：模块先搜自己，再搜全局作用域`
只翻 `lk.mods[1].symbolic` 就让同一条重定位从 `0x400100` 变成 `0x11000200`（含"未定义
落回全局""弱定义压过前面的强定义"两条腿），`link DT_SYMBOLIC：扁平符号表表达不了的
那一对` 钉 `link_symbolic_conflict`，`elf` 的两条腿从"必须拒绝"改成"必须解析并记录
`has_symbolic`"（连 `DF_SYMBOLIC` 的另一种写法一起）。因为没有一个结构体变大，§3 的
每个钉值**逐字节不动**：静态四组 `38,923,663` / `42,215,441`（`43f6c48a…`）/
`38,992,925` / `42,291,912` B，真实对 `33,377,179` / `33,377,167` B（stdout 6 B 与
2,031 B），uya-agent `95,687,817` B / `be1007db…` 且 guest 打印 `uya-agent 1.1.0`、
exit 0（`--argv uya-agent,--version` 是这个钉值的一部分，少了它就是 `95,687,821` B）；
405/405、docker 29/29、guest 130 checks 全不动；单元测试 elf 21、**link 57 → 59**、
decode 143、lift 512、`wasm/module` 206 全 0 失败。node 的 `DT_SYMBOLIC` 拒绝消失，闭包
20 个模块 / 74,911,232 B 现在**全部解析并链接成功**，露出来的下一道墙**没有指令地址**
——它是模块级属性 `NO_TEXT`：`ELF has no executable section to lift`，元凶是闭包里唯一
的数据型 DSO `libicudata.so.76`（9,040 B，`.rodata` 0x40 B + 零长 `.eh_frame`，没有
`.text`），单独提它一行复现同一句；顺带记一个下一片该修的小毛病：该报文的前缀是**主
程序**路径而不是失败的模块（`NO_TEXT` 走 `diag.plain`，不带位置）。有标签的 5/20 个模块
恰恰全部自指行数为 0（`ld -Bsymbolic` 已静态绑定），所以运行期那半边在 node 上是惰性的，
这也是接受标签就能直接过关的原因；`PT_TLS` 的多模块布局与版本化符号因此往后挪一位，
排在"数据型 DSO 没有代码可提"之后。补丁在全新 `/tmp/v6i` 副本上 `patch -p1 -F0` 干净
（10 个文件、零 offset、零 fuzz、无 reject），`rm -rf build && sh build.sh` 得
**24,255,932** B / 67,581 符号 / sha256
`e9aadadca184eb5aaeb2a5027d29b6c6f034878332b86b2e1fff275c5775806f`（与施工树的
`build/x64lang` 逐字节相同），用它重出的静态 `--soft-mmu` 与 uya-agent 两个钉值完全相同。

第 38 片是 `d3-s6k-data-only-dso`（S6k：数据型 DSO 的**角色判定**，外加把报文指向
正确的模块，见 `docs/x64lang-direct-d3-plan.md` 9f.17），零 offset、零 fuzz 接在
`d3-s6j-dt-symbolic` 之后，碰 4 个文件：`src/x64/elf.c6`、`src/x64/lift/scan.c6`、
`src/x64/link/deps.c6`、`tests/run.sh`。它与前 37 片的分界：**没有动解码器、没有动
下降表、没有动块模型、没有动 wasm 发射，也没有让任何结构体变大**——它把一个**拒绝**
改成一次**角色判定**。`NO_TEXT` 原本在 `src/x64/elf.c6:1678` 的 `parse_into()` 里，
也就是解析期，而一个文件**看不见自己的角色**：同一个 9,040 B 的镜像，作为程序的
`--lib`/DT_NEEDED 成员是合法的（贡献数据、重定位行、符号定义，一行代码都不贡献），
作为主程序或 `--program-module` 就不合法（`@_start` 必须能跑起来）。所以本片让
`parse_into()` 不再看 `text_section()`（`NO_TEXT = 11` **退役但保留号位**，像 20 号
RELOC_TYPE 一样，后面每个错误码的文档值都不动），判定搬到两个知道角色的地方：
`lf_collect_entry()`（进程入口所在模块必须带代码）与 `lf_decode_function()`（种下了
函数就必须有节可解码），两处都**按名字**拒绝。于是数据型模块在程序里变成一个
**代码段为空、数据镜像为真、符号表为真的模块**：`text_section()` 是 NULL、
`LiftMod.has_text == 0`、发现阶段不为它种任何函数（`lf_sym_in_text` 本来就要求符号
落在可执行节里），所以 `@x64_m<id>_*` 一个都不发；它的 PT_LOAD 照常映射进自己的窗口，
`.rodata`/`.dynamic`/`.dynsym` 都在；`lk_symbol` 照常从它的定义取值，
`lf_collect_exports` 把 `STT_OBJECT` 的导出发进 `@x64_sym_*`（kind 2）；它的重定位行
照常进 `lf_count_rows`/`lf_reloc_row`，地址仍过 `lf_has_abs`，所以一条
`R_X86_64_64`/`RELATIVE` 指到它的 `.rodata` 是合法目标。另一半是**报文**：DT_NEEDED
模块的解析失败在 `lk_try_load()` 里原样上传，最后被 `main.c6` 的
`fail_input(c->input, …)` 冠上**主程序**路径，于是 libicudata 的拒绝被写成
"`/tmp/ga_node/rootfs/usr/bin/node: ELF has no executable section to lift`"——
点错了模块；本片在 `lk_try_load()` 里把候选路径补在报文前（独立缓冲 `g_dep_msg`，
因为 `ex.msg` 可能本身就指向 `g_msg`，`snprintf` 不能自拷贝），同一句话变成
"`bad/prog: badlibs/libdat.so: file is smaller than an ELF64 header`"：主程序路径还在
（那是 CLI 的前缀），但**理由挂在失败模块的路径上**。这一片能被**运行期**证明而不是
靠声明：`tests/run.sh` 的 M2 L22 造一个**没有 `.text`** 的 DSO（`libdat.so`：只有
`.rodata` 里一个 `const unsigned long = 42`，与 libicudata 同形），程序 `_start` 退出
`s6k_payload + 1`；两条腿只差 `-fPIC`，也就是只差哪一条重定位行把值跨过模块边界——
`prog.copy` 走 `R_X86_64_COPY`（`modules=2 relocs=0 copies=1`）、`prog.pic` 走
`R_X86_64_GLOB_DAT`（`modules=2 relocs=1 copies=0`），原生 **exit 43**、直连工件也
**exit 43**——被悄悄丢掉的话读 0、退出 1，所以 43 是"那 42 真的从数据型模块的镜像里
读出来了"的运行期证明，`modules=2` 则说明它进了程序而不是被跳过；另外四条断言钉住
诊断：数据型**程序**按名字拒绝（`libdat.so: no executable section to lift: the process
entry must run code, and this module has none`），坏 DSO 的理由挂在**它自己的路径**上
（程序与坏模块刻意放在不同目录，所以能证明的是"理由在模块路径上"而不是"报文里没有
程序路径"），以及 IR 链照样能提升一个含数据型模块的程序。单测只有一条，在 `elf`：
`FK_NO_TEXT` 合成镜像把 1 号节从 `.text` 改成 `.rodata`（**没有**可执行节，而不是空的
可执行节），断言 `parse_into()` 成功、`text_section() == NULL`、`.rodata` 仍
`SHF_ALLOC` 且非 `SHF_EXEC`、`find_symbol` 仍找得到定义、重定位行仍是 6 条
（`.rela.dyn` 2 + `.rela.plt` 1 + `DT_RELR` 3）、`has_dyn`/`nsym`/`ndynsym` 都还在，
同一构造器的 `FK_VALID` 仍报告一个可执行节。因为没有一个结构体变大，§3 的每个钉值
**逐字节不动**：静态四组 `38,923,663` / `42,215,441`（`43f6c48a…`）/ `38,992,925` /
`42,291,912` B，真实对 `33,377,167`（`ffd99df0…`）与 `33,377,179`（`74047c88…`）B
（stdout 2,031 B 与 6 B，`modules=2 relocs=1540 copies=7 plts=7`），uya-agent
`95,687,817` B / `be1007db…` 且 guest 打印 `uya-agent 1.1.0`、exit 0；405/405
（`mismatched 0`、`excluded 184`）、docker 29/29、guest 130 checks 全不动；单元测试
elf **21 → 22**、link **59 → 60**、`wasm/module` **206 → 207**（后两个各 +1 只是因为
`link`/`wasm/module` 的 `-test` 闭包把 `elf` 的用例也注册进来，不是新用例）、decode
143、lift 512、machine 193、lower 455 全 0 失败。node 的 `NO_TEXT` 拒绝消失，闭包
20 个模块 / 74,911,232 B 现在**全部解析、链接并走完 `--dump-symbols`**，
`libicudata.so.76` 作为第 20 个模块带着它的 `.rodata`（0x40 B）和 `icudt76_dat` 出现；
露出来的下一道墙**不是语义也不是预算，而是每函数上限**：node 自己的
`_ZN2v88internal8compiler13CodeGenerator23AssembleArchInstructionEPNS1_11InstructionE`
在 `0x0000000000ad69d0` 有 **`0x2216a` = 139,626 B**（`MAX_INSNS` 65,536 的 2.13 倍），
判定在 `lf_insn_cap()`（`src/x64/lift/discover.c6:907`）且**在计划之前**就跑，所以
node 无论带不带 `--lift-all` 都到不了 `plan=`/`lift=`——闭包报不出计划数字的原因是
node 自己的那个大函数，不是数据型模块，那是下一片（每函数指令预算 / 分块解码）的墙。
补丁在全新 `/tmp/v6j` 副本上 `patch -p1 -F0` 干净（**4 个文件**、12 个 hunk，无 reject、
零 offset、零 fuzz），`sh build.sh` 得 **24,306,616 B / 67,826 符号** / sha256
`697c7284ab8f668c2b74570be61783646177e0e01aede7dc86f71883c52a4d23`（与施工树的
`build/x64lang` **逐字节相同**）；比第 37 片的 `24,255,932 B / 67,581 符号` 大
**+50,684 B / +245 符号**，全部来自新加的那一个 `elf` 测试块（测试代码也编进二进制），
不是发射侧变化——所以四条产物钉值与 `--stats` 的 5 行一位不动。顺带记一个**不属于
本片**的既有缺陷：`c6c -test` 的注册表是固定 512 槽（`tests/run.sh` 里已经写了），而
`lift` 的 import 闭包注册的是 192 个不同用例 × 重复 import = 512 行，于是
`src/x64/lift/tests.c6` 自己的 22 个测试块**一个都不跑**，所以本片两条提升侧断言放在
`tests/run.sh` 的 L22 里而不是加进不会执行的 `test` 块（加进去只会挤掉别人的槽位）；
`lift 512` 因此是**上限**，不是"512 条都跑了"。

第 39 片是 `d3-s6l-insn-cap`（S6l：每函数指令上限 `MAX_INSNS` 65,536 → 262,144，并把
"上限"与"上限要的内存"绑成**一个决定**，见 `docs/x64lang-direct-d3-plan.md` 9f.18），
零 offset、零 fuzz 接在 `d3-s6k-data-only-dso` 之后，碰 5 个文件 10 个 hunk：
`src/x64/machine.c6`(3)、`src/x64/lift/discover.c6`(3)、`src/x64/lift/driver.c6`(2)、
`src/main.c6`(1)、`tests/run.sh`(1)。它与前 38 片的分界：**没有动解码器、没有动下降表、
没有动块模型、没有动 wasm 发射，也没有让任何结构体变大**——只改一个数、四条编译期
断言、一条报文、一条运行期几何检查和一条 `tests/run.sh` 腿。**没有走另外两条路**，理由
都是量出来的：①"按需分配"其实**已经是现状**——`lf_insn_cap()` 从**最大的 STT_FUNC
st_size** 取 `insn_cap`，三个数组各 `calloc` 一次、一个函数一个函数地复用，所以一个
2,000 条指令的函数**本来就不为** 139,626 付钱（静态 busybox 的 `insn_cap` 是它自己
最大的那个函数，不是 65,536）；②"分块/切块"不是改上限而是换数据结构——块模型要求
每个直接分支目标是**本函数**的一条指令起点（S6f 刚把这条规则收紧），而跳表和 setjmp
续点又指向函数内的任意地址，切开要么需要一张"地址→块"的映射，要么破坏这条不变量。
上限取 **262,144** 是推出来的而不是猜的：139,626 是**任何真实输入里最大的一个函数**，
2^17 = 131,072 仍然拒绝它，所以 2^18 是最小的 2 的幂（1.88 倍余量）；其它实测是
uya-agent 33,883、alpine busybox 16,384（合成体，`LF_SYNTH_MAX_BYTES`）。node 闭包
20 个模块 72,866 个 STT_FUNC 里**只有 node 自己**有超过 65,536 的函数（139,626 /
87,098 / 71,040 三个），其余 19 个模块最大 14,984——所以这是"一个二进制的三个函数"，
不是"闭包普遍很大"。内存侧：一个槽 = `Insn` 192 + `leaders` 的 `sizeof(bool)` **4** +
`Fixup` 112 = **308 B**（c6c 的 `bool` 是 int，`leaders` 是 `calloc(insn_cap,
sizeof(bool))`，所以它真的是 4 B/槽——手写的 305 在编译期就被 `sizeof` 和打回了，这正是
静态断言存在的理由）；上限处 262,144 × 308 = **80,740,352 B**，node 实际 139,626 × 308
= **43,004,808 B ≈ 41 MiB**，两者都是**每程序一次**的临时分配、且只有真有那么大函数的
程序才付。绑定分四层，和 `WX_MAX_ROWS`/`W_MAX_MODULES`/`RELOC_TOTAL_MAX` 同一套写法：
`x64.machine` 两条 `_Static_assert`（`INSN_SLOT_BYTES` 必须等于三个 `sizeof` 之和；
`MAX_INSNS × INSN_SLOT_BYTES ≤ DECODE_ARRAYS_MAX` = 80 MiB，所以**单独抬高上限会编译
失败**）、`x64.lift` 两条（`LF_SYNTH_MAX_BYTES`/`LF_SEED_CAP_BYTES` ≤ `MAX_INSNS`，否则
**每个 stripped 镜像**都会被拒）、`src/main.c6` 一条运行期几何检查带三个数字（跨树
二进制）。报文也换了：原来 `a function needs more bytes than MAX_INSNS at
0x000000000002216a` 把**字节数**塞进地址槽、既不点名模块也不点名符号，现在
`a function of 263749 bytes is over MAX_INSNS (262144) at 0x0000000000401000: check`，
肇事者不在主程序时再加 `libs6l.so: ` 前缀（S6k 那条"报文点对模块"的规则）。这一片能被
**运行期**证明而不是靠声明：`tests/run.sh` 的 M2 L23 造一个**单函数 119,767 B**
（`0x1d3d7`，旧上限的 1.83 倍）的直筒函数——20,000 条 `addq $i, %rax` 的加数**互不相同**，
所以它们的和是编译期常量 20,000×20,001/2 = 200,010,000，guest 自己那条 `cmpq` 就是"20,000
条指令一条都没丢"的证明（M2 L20 的 sum-over-distinct-slots 手法用在指令而不是重定位行
上）——它**计划、下降并跑出 exit 42**（`plan=2 direct_functions=2 direct_insns=20009`，
工件 495,959 B）；另一个 263,749 B 的函数（`0x40645`）**仍被按名字拒绝**，且测试把拒绝
报文里的上限数字**读回来**与两个夹具的符号大小比对，所以上限和夹具任一方向漂移都会红。
因为没有一个结构体变大、也没有一处发射变化，§3 的每个钉值**逐字节不动**：静态四组
`38,923,663` / `42,215,441`（`43f6c48a…`）/ `38,992,925` / `42,291,912` B，真实对
`33,377,179`（`74047c88…`）/ `33,377,167`（`ffd99df0…`）B 与 stdout 6 B / 2,031 B，
uya-agent `95,687,817` B / `be1007db…` 且 guest 打印 `uya-agent 1.1.0`、exit 0；
405/405（`mismatched 0`、`excluded 184`，工具重出的 `build/parity/guest.wasm` 仍是
**42,291,892 B / `c15aed6b…`**，与未打本片的 `/tmp/v6k` 逐字节相同）、docker 29/29、
guest 130 checks 全不动；单元测试 16 个套件的计数**一位不动**（decode 143、link 60、
elf 22、`wasm/module` 207、lift 512、machine 193、lower 455、`wasm/lower` 4、
`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23、ir 12、types 3、
diag 6、hash 5，全 0 失败）——本片**没有加任何 `test` 块**，理由同第 38 片：`lift` 的
512 槽注册表已经满了，加进去只会挤掉别人的槽位，所以提升侧断言都在 L23 里。node 的
`MAX_INSNS` 墙**确实塌了**（不再有任何 `MAX_INSNS` 拒绝），露出来的下一道墙是**另一个
每函数上限**，但性质不同：node 没有 `.symtab`，它的函数全是 `lf_synth_bounds` 合成的，
而合成的走查被 `LF_SEED_CAP_BYTES`（8,192）和 `LF_SEED_CAP_INSNS`（2,048）两道界卡住，
停在一个**真的函数入口**上（`sub_00000000105d0a20`，`st_value 0x5d0a20`，字节是
`55 48 89 e5 41 57 41 56 41 55 41 54 53 4c 8d 9c 24 00 a0 ff ff 48 81 ec 00 10 00 00`
——`push %rbp` / `mov %rsp,%rbp` / `push %r15..rbx` / 栈探针循环 / `sub $0x5c8,%rsp`），
它上面最近的一个 dynsym 符号是 `main`（`0x5d6500`，差 23,264 B）。所以 node 仍然到不了
`plan=`，而**下一片的正确解法不是再抬一个数，是给"没有 `.symtab` 的模块"一条函数边界
规则**（详见 9f.18 末段）。补丁在全新 `/tmp/v6k` 副本上 `patch -p1 -F0` 干净（**5 个
文件**、10 个 hunk，无 reject、零 offset、零 fuzz），`sh build.sh` 得 **24,309,133 B /
67,836 符号** / sha256 `c69e4058552d6e583602c1ad61f9aca788c342e226681df6258222730870d404`
（与施工树的 `build/x64lang` **逐字节相同**）；比第 38 片的 `24,306,616 B / 67,826 符号`
大 **+2,517 B / +10 符号**，全部来自新报文的两条 `snprintf` 分支、`main.c6` 的运行期
几何检查和 L23 的注释，不是发射侧变化。

**40. `d3-s6m-zero-length.patch`——零长度缓冲区不需要映射地址（S6m）**

`write(fd, buf, 0)` 在 `--soft-mmu` 下是 `bad guest address … width 0`（exit 134），与
`buf` 有没有映射**无关**：`__w_xlate` 的接受规则第一项是 `width > 0`，而
`wm_syscall_xlate` 把 `WM_SYS_PTR` 里带运行时长度的行（`read`/`write`/`getrandom`/…）
的客户 count 原样当 width 传下去。本片把规则改对：`width == 0` 在 `__w_xlate` 的 body
开头就返回 `win_low`（表的**最低客户基址** = scratch 行的 base，一个既合法客户地址、
又合法线性偏移、且**不可观测**的值——长度是 0，那 0 个字节永远不被读写），并把
`width > 0` 这一项从接受规则里**删掉**（早退之后它只是死代码，而它作为规则是错的）。
选 `__w_xlate` 而不是 syscall 编排层的理由写在 §9f.19：规则是关于**字节**的，0 个字节对
任何地址都成立；修在编排层会给 `WM_SYS_PTR` 的 31 行各发一份同样的 `if (len == 0)`，而且
宽度在提升期根本不可知（它在客户机寄存器里）。

+327/−18 行（`src/x64/wasm/lower.c6` 5 个 hunk、`src/x64/wasm/module.c6` 2 个、
`tests/run.sh` 2 个、两个新夹具各 1 个），在全新 `/tmp/v6k` 副本上 `patch -p1 -F0` 干净
（**5 个文件**、11 个 hunk，无 reject、零 offset、零 fuzz），`sh build.sh` 得 **24,308,172 B /
67,826 符号**（比第 38 片大 `+1,556 B`，全是 `wl_emit_xlate` 的新语句）。**发射侧只有
`__w_xlate` 的 body 变**：3,952 个 body 里 1 个（函数索引 5）177 → 181 B，所以每个
**软模式**产物恰好 `+4 B`、**非软模式产物一位不动**——静态 `plain` 与 `--lift-all` 两组
的字节和 sha 前后完全相同。四条产物钉值全部按 `+4 B` 重出（见 §3）：静态 `--soft-mmu`
`42,215,441` → **`42,215,445`**、`--lift-all --soft-mmu` `42,291,912` → **`42,291,916`**、
真实对 `echo hello` `33,377,179` → **`33,377,183`**、`--list` `33,377,167` →
**`33,377,171`**（两份 stdout 6 B / 2,031 B 不变）、uya-agent `95,687,817` →
**`96,571,793`**。**uya-agent 那笔要分行读**：本片自己的贡献是 `+4 B`
（同一 ELF 在未打本片的 `/tmp/v6k` 上是 `96,571,789`），另外 `+883,972 B` 来自
`~/.local/bin/uya-agent` 这个**输入 ELF 在 06:43 被换过**（旧 ELF 已不在盘上，新的是
`8,004,784 B / 7ad1a05e…`）；新旧两个产物都 exit 0、stdout `uya-agent 1.1.0` 16 B，
逐字节相同。

**41. `d3-s6n-stripped-bounds.patch`——没有 `.symtab` 的模块用自己 unwind 索引里的 FDE 当函数边界（S6n）**

§9f.18 把 `MAX_INSNS` 那道墙推倒之后露出来的下一道墙**不是常数问题**：node 没有 `.symtab`，
它的函数全是 `lf_synth_bounds` 合成的，而合成的界只有"上方最近的 STT_FUNC"（`.dynsym`
只有 48,982 行、40,960 个已定义 FUNC，覆盖不了 `.text` 的 28,004,352 B）、section end
（27 MB 外）和两道 cap（`LF_SEED_CAP_BYTES` 8,192 / `LF_SEED_CAP_INSNS` 2,048），于是停在
`sub_00000000105d0a20`（`st_value 0x5d0a20`，上方最近的 dynsym 是 `main` @ `0x5d6500`，
差 23,264 B）——那是一个**真的函数入口**，只是它的范围没有任何符号说出来。本片给
stripped 模块一条**模块自己断言**的边界规则：`PT_GNU_EH_FRAME` → `.eh_frame_hdr` 的排序表
→ 覆盖种子的那条 FDE 的 `pc_begin..pc_end`（编译器为那个栈帧写的 CFI 记录，node 有 65,253
条、覆盖 `.text` 的 91.2%，种子那条正是 `0x5d0a20..0x5d64f7` = 23,255 B）。界取
`min(上方最近的 STT_FUNC, FDE 的 pc_end, section end)`；**命中断言时两道 cap 不再参与**
（cap 是安全阀，不是边界），只剩解码数组容量，而 `lf_insn_cap` 现在也把该模块索引里最大的
FDE 计入（只在 `!has_symtab` 且 ≤ `MAX_INSNS` 时），所以它仍是"从输入算出来的数"。规则
**从不在函数内部造边界**：FDE 只用来界住一个已经是入口的种子，从不用 `endbr64`／对齐
`nop` 串／`int3` 填充这些形状信号去切函数（它们在函数体内合法出现，拿它们当边界就是静默
地把一个函数劈成两半）；没有断言时仍然**按名字拒绝**，并新增一条尾注说出**缺的是什么**
（`; the module asserts no extent for it: no .symtab row above it, no FDE covering it in its
PT_GNU_EH_FRAME index, so 8192 bytes of LF_SEED_CAP_BYTES is the only bound`）。**有
`.symtab` 的模块一位不动，而且是按构造**：规则的第一道闸就是 `!has_symtab`，unstripped
镜像走它原来的 sized-STT_FUNC 路径，新代码一行都不执行——所以下面每条钉值不变的原因不是
"碰巧没走到"，是"不可能走到"。实测 node **过了这道墙**，露出的是**另一类**墙：
`66 0f 10 8d 48 ff ff ff`（`movupd`）在 `_ZN2v88internal17JSTemporalInstant5SinceE…`
（`st_value 0x1739470`、`st_size 1,051`）的第 674 字节、`st_value 0x1739712`——这是**解码器
覆盖**（`src/x64/decode/sse_forms.c6` 有一条测试明确把 `66 0f 10` 钉在子集之外），与边界
无关，所以 node 仍然报不出 `plan=`/`lift=`（`--survey` 停在同一处，`0f 10` 是硬解码错误，
不是 `--lift-all` 能跳过的特性类）；但失败地址从"种子的界"（`0x5d2a20`）移到了 `.text`
里再往后 18 MB 的一条指令，同一个闭包从 53.7 s 停在下界变成 57 s 停在这里。夹具
`tests/run.sh` M2 L24：一个 **119,783 B**（字节上限的 14.6 倍）的函数、体内带 `endbr64`
与 16 字节对齐填充串，`plan=2 direct_functions=2` 且 guest 自己那条 `cmpq` 证明 2 万个
加数一条没丢（exit 42）；同一份源码 `-Wl,-s -Wl,--no-eh-frame-hdr`（stripped、`.eh_frame`
还在、索引没了）**按名字拒绝**，报文里那个 cap 与夹具真实的 FDE 范围互相夹住
（`119,783 > 8,192`），unstripped 的同源构建 `plan=2`。补丁在全新 `/tmp/v6l` 副本上
`patch -p1 -F0` 干净（**4 个文件**、14 个 hunk——`src/x64/elf.c6` 5、
`src/x64/lift/discover.c6` 7、`src/x64/lift/driver.c6` 1、`tests/run.sh` 1；+811/−13 行，
全 `patching file`，无 reject、零 offset、零 fuzz），`sh build.sh` 得 **24,757,584 B /
67,972 符号**、磁盘上 `build/x64lang` 26,110,376 B / sha256
`1d4fb98e4a3d6813b906bfb8c0f59b16386ee8b2af2d5ac4850d934c8935e1d8`（与施工树逐字节相同）。
**钉值一位不动**：静态四组 `38,923,663` / `42,215,441`（`43f6c48a…`）/ `38,992,925` /
`42,291,912` B，真实对 `33,377,179`（`74047c88…`）/ `33,377,167`（`ffd99df0…`）B 与
stdout 6 B / 2,031 B，uya-agent `96,571,789` B / `e368c860…` 且 guest 打印
`uya-agent 1.1.0` 16 B、exit 0；405/405（`mismatched 0`、`excluded 184`，工具重出的
`build/parity/guest.wasm` 仍是 `42,291,892` B）、docker `29/29`、guest `130 checks`，
单元测试 9 个套件计数一位不动（decode 143、`wasm/module` 207、link 60、elf 22、lift 512、
`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23，全 0 失败）——本片
**没有加任何 `test` 块**（`lift` 的 512 槽注册表已满、`elf` 的 22 个是钉值），提升侧断言
都在 M2 L24 里。

**42. `d3-s6o-trap-reason-9.patch`——trap reason 9 的文案补全（S6o）**

陷阱行 `x64lang: guest trap at 0x<16 位小写十六进制> reason N (<文字>)` 的文字表在几处
不齐：`js/errors.mjs` 只到 reason 5，`wasm/x64_runtime.c` 与 `src/x64/wasm/alu.c6` 的
`switch` 只到 case 8，`docs/semantics.md` 的 reason 表只到第 8 行。本片只补**文案**，
不碰发射与语义：`js/errors.mjs` 补 reason 6–9（`misaligned SSE memory operand` /
`misaligned guest call stack` / `guest return address mismatch` / `host refused a
service`）；`wasm/x64_runtime.c` 与 `src/x64/wasm/alu.c6` 各补 `case 9`；
`docs/semantics.md` 补第 9 行（主机拒绝了客户机无法绕过的服务，如 `rdtsc` 降成的
`clock_gettime(228)` 返回负 errno，见 §2.28）；`src/x64/wasm/alu.c6` 另新增一个单测
`陷阱文本覆盖 reason 6 到 9`，逐字节比对四行完整陷阱文本。**4 个文件、5 个 hunk**
（`docs/semantics.md` 1、`js/errors.mjs` 1、`src/x64/wasm/alu.c6` 2、
`wasm/x64_runtime.c` 1），这 4 个文件与 S6n 动的文件互不相交，所以追加在链末尾即可。
在 `/tmp/v6m` 的这 4 个基线文件副本上 `patch -p1 --dry-run -F0` 与真实应用都是 exit 0
（无 reject），应用后与施工树 `/tmp/v6o` 的对应文件逐字节相同。**钉值不变**：静态
busybox `42,215,445` B / `113cb636…`、uya-agent `96,571,793` B / `7f6111d1…`——原因是
本片只改文案表。验收时记录；本次落地没有重出这些产物，`tests/run.sh` 完整回归与
`build-wasm.sh` 完整链接都没跑。

**43. `d3-s6p-fpu-control-bit6.patch`——`fldcw`/`fldenv` 强制 x87 控制字 bit 6（S6p）**

架构规定每次装载 x87 控制字时 bit 6 恒为 1：`fldcw 0x0000` 经 `fnstcw` 读回 `0x0040`，
`fldcw 0x003f` 读回 `0x007f`，`fldcw 0xffff` 读回 `0x1f7f`（保留位 7 与 13–15 读回 0）。
IR 模型（`x64.lower.x87` 的 `x87_fldcw`/`x87_fldenv`）与直连后端的 `fxrstor` 早就存
`(v & 0x1f3f) | 0x0040`，直连后端的 `fldcw`/`fldenv` 却只存 `v & 0x1f3f`，所以装入
`0x0000`/`0x003f`/`0xffff` 的程序读回 `0000`/`003f`/`1f3f`，硬件答 `0040`/`007f`/`1f7f`。
这就是 plan §9f.10 记下、并与 `docs/semantics.md` §2.12.3 一起点名要交给"管控制字的那一片"的偏差。
本片关闭它：`src/x64/wasm/lower.c6` 的 `WX87_FLDCW`、`WX87_FLDENV` 两处在 `AND 0x1f3f`
之后各加一行 `OR 0x0040`，顶部注释改为"三条装载路径都存 `(v & 0x1f3f) | 0x0040`"，不再写
"`fldcw`/`fldenv` 留着不动"；新增差分夹具 `tests/fixtures/s6p_fpucw.c`（原生 stdout 即
oracle，记录 `start`、`fldcw` 7 个控制字、`fldenv` 4 个控制字、`stenv`、`fstcw`；其中
`stenv` 证明存储路径没被连带改坏）；`tests/run.sh` 加 `build_fixture s6p_fpucw.c
s6p_fpucw` 与 `d6_case s6p_fpucw "$FIXTURES/s6p_fpucw"` 各一行。**3 个文件、6 个
hunk**（`lower.c6` 3、`s6p_fpucw.c` 1、`run.sh` 2；+137/−11 行，8,310 B），与 S6m 在
`lower.c6` 的最后一个 hunk（1372 行附近）、S6n 在 `run.sh` 的 hunk（7782 行之后）
**不重叠**，S6o 不碰这三个文件，所以追加在链末尾即可；在 `/tmp/v6m`（已含
S6m/S6n/S6o）的干净副本上 `patch -p1 --dry-run -F0` 与真实应用都是 rc=0。

**这一片改了发射路径，所以钉值会动**：每个 `fldcw`/`fldenv` 站点多发 8 B。静态 busybox
`--soft-mmu` `42,215,445` → **`42,215,477`**（站点 4，+32，`113cb636…` →
`acb83c5575f62a0d55b1da8e590862a470a6c3cfa10ae64167374f51f059b11d`）、`--lift-all
--soft-mmu` `42,291,916` → **`42,291,948`**（`ad764d3900762c81bdc26d812e493d7bf7b3d761c271c2a5ef06f933b91d0634`）、
parity guest `42,291,896` → **`42,291,928`**（`8d6f55c3afe8353743e6a13e0dbc4430f76e637673ccf8a5560502ee4bfa13d1`）、
uya-agent（`--lift-all --argv uya-agent,--version`）`96,571,793` → **`96,571,817`**（站点 3，+24，
`7f6111d1…` → `673dd4cea7b15d398aa13e31a9a2c20065b75d2ac8b86bc45d4f4cc3351bfe40`）、真实对 `echo hello`
`33,377,183` → **`33,377,447`**（站点 33，+264，`92add96a5d6bf678ec52bb52b61767159c3db000518a6b2f6028e50d3232d67e`）、
`--list` `33,377,171` → **`33,377,435`**（`8f6a52c800585b40d1229122f505e04ba5be30ff7c9b25f070f03d7767e924e5`），
两份 stdout 仍是 6 B / 2,031 B；goal-acceptance 的 lift 命令不带 `--argv`，口径与"真实对"不同，
同一条命令 `33,377,180` → **`33,377,444`**（也是 +264；这一条没有可核对的 sha 前缀，不写）。
uya-agent 的 guest 输出 `uya-agent 1.1.0` 16 B 与修复前逐字节相同。

**如实写下的限制**：完整 `tests/run.sh` 回归与 `build-wasm.sh` 完整链接**没跑**；第 4 道闸里
`fxtract`/`fdecstp`/`fincstp` 共 216 行被 direct 后端按既有子集限制拒绝、**未核对**；第 4
道闸**证明不了 bit 6 修复本身**（只有 `frndint` 用了 `fldcw`，而且控制字本来就带 bit 6），
证明靠 `s6p_fpucw` 差分夹具；`df -h` 在 goal-acceptance 的原始字节行是 FAIL，由 §5.3.2 通道判
PASS，"修复前就有"是**推断**，没有拿 v6m 对照实测；上面的钉值是**验收记录，不是本次落地重出的**
（落地时只对 `/tmp/v6p` 里已有的产物按大小找到、用 `sha256sum` 核对了大小与前缀）。另外，sub-165 的测试修复补丁也会改
`tests/run.sh`，但 hunk 位置不同，落地顺序在本片之后另行处理。（已由第 44 片 `d3-s6q-test-assertions` 承接，见下一条。）

**44. `d3-s6q-test-assertions.patch`——测试断言与夹具对齐到本链自己的发射（S6q）**

链头往后，`tests/run.sh` 里有 **7 处断言**写的还是**更早的发射**（4 条 VEX skip/硬错误腿的期望
地址与字节、3 条 D2 的 `stats backend=` 宽模式），**2 个 fixture**写的还是**更早的字节**
（`addrfunc.c` 缺那条 `vpaddd`、`sseref.c` 还用已能 lift 的 `f2xm1`），`src/x64/lift/tests.c6`
里另有 **3 条 IR 形状断言**在链头的产物上不可能成立。本片不改任何发射路径，
只把测试侧对齐：**4 个文件、18 个 hunk、+94 / −31 行、13,103 B**（`src/x64/lift/tests.c6` 4、
`tests/run.sh` 12、`tests/fixtures/sseref.c` 1、`tests/fixtures/addrfunc.c` 1）。逐处：

- `tests/fixtures/addrfunc.c`：回调补一条 `vpaddd`（`c5 f9 fe c0`）——`vmovd` 被解码器认领、
  `vpaddd` 不认领，于是"第一个未认领指令"落在回调 **+4**，skip 报告与硬错误的地址才有对象可指。
- `tests/run.sh` 的 `ifunc_skip` / `addrfunc_avx` / `addrfunc_avx_direct` / `funcptr` 四条腿：
  新增 `skip_avx_op_hex` / `aa_op_hex` / `ad_op_hex` / `fp_avx_op_hex`（= 函数地址 +4 或 +8），
  期望字节从 `[c5 f9 6e c7]` 改成 `[c5 f9 fe c0]` / `[c5 f9 fe c1]`，direct 的硬错误文案改成
  带类名的长句（`unsupported opcode: VEX map 1 pp 1 opcode 0xfe is not a modelled form at 0x…
  [c5 f9] in addrfunc_cb`）。
- `tests/run.sh` 的 D2 三条腿：`grep -E '^x64lang: stats backend='` 收到
  `'^x64lang: stats backend=direct funcs='`——原模式会把 IR 后端那行也匹配上，于是
  `structured/dispatcher/reachable` 三个数是从错的行 sed 出来的。
- `tests/fixtures/sseref.c` + 它的那条腿：错误路径的输入从 `f2xm1`（`d9 f0`，第 5 片
  `d3-s4a-f2xm1` 之后已经能 lift）换成 `fptan`（`d9 f2`，直连后端仍无 lowering 行）。
- `src/x64/lift/tests.c6`：`@x64_dispatch_fn` 的行读取换成 `lf_test_fn_row`（名字不是十进制数，
  `lf_test_row` 读不了）；old-switch 的 case 标签从 `label %c` 收到 `label %L`（裸 `%c` 会被搜索
  代码自己的 `label %cont` 命中）；`DT_INIT`/`DT_FINI` 的"两次调用"从**相邻文本**改成**在
  `x64_init_module`/`x64_fini_module` 体内数两次**——运行时每次 hook 调用前都要压返回地址并写
  `%rip`，两条调用从来就不相邻。

**基线是本链的链头**（`51efc9f` + 上面 43 片），不是裸 `main`。本次落地在 `/tmp/v_chain`
（`51efc9f` 的全新副本按 §1 顺序贴满 43 片：43/43 rc=0，其中 9 片带 offset（共 36 个 hunk 有
偏移：`d3-s4a-f2xm1` 6、`d5-s0-data-carve` 8、`d5-s1-memory` 5、`d3-s4c-fpatan` 6、
`d3-s5b-lea-reach` 4、`d3-s4b-fyl2x` 4、`d3-s4b2-fyl2xp1-singular` 1、`d3-s6n-stripped-bounds` 1、
`d3-s6p-fpu-control-bit6` 1），**fuzz 0、reject 0**）上核对过：这棵树的 `tests/run.sh` 是 8,839 行、
sha256 `58f7a0b03fe37d5e38ed6a8a27bfbed0d61d0326f9f7ae38bfd3443a372da0e1`，与上一轮的链头
副本 `/tmp/s6q_work/base_s6p` 逐字节相同（`diff -rq` 只报出那两个非源码文件）。在这棵链头上
`patch -p1 --dry-run -F0` 与真实应用都是 **rc=0、18 个 hunk 零 offset 零 fuzz**，无
`.rej`/`.orig`；用"链头 vs 套好后"的四个文件重出的 diff 与落库的补丁 `cmp` **逐字节相同**
（`73071f803297c939a8c211169393c64bb1c979b88b73ddacf6cb2b36d801aacd`，13,103 B），所以本片
**不需要重导**。作为对照：把这同一份补丁贴到**裸 `main`**（不贴链）上，`run.sh` 的 12 个 hunk
里 11 个带 `-103` 行 offset（`main` 的 `run.sh` 只有 6,637 行、317,491 B，链头是 8,839 行、
425,187 B），而且四条 VEX 腿会因为产物里没有链上的解码器而变红——这正是"补丁属于链头"的证据。
上一轮留在 `/tmp/v6m_tests_fix.patch` 的那份（9,242 B、3 个文件、14 个 hunk，没有
`tests.c6` 部分）基线更早，与本片**不可先后套用**，以本片为准。

**全量回归（本次实测，两棵树并行跑，各自 `LOCK`）**：链头不带本片 = `1157 ok, 1 skip`、
22 条 `FAIL`，exit 1；链头 + 本片 = **`1170 ok, 1 skip`**、9 条 `FAIL`，exit 1。转绿的正好
**13 条**，全在上面那几处里（`ifunc_skip` 1、`addrfunc_avx` 3、`addrfunc_avx_direct` 1、
`funcptr` 1、D2 3、`sseref` 4）；`c6` 单测两棵树都是 `1465 test(s) across 15 modules,
0 failure(s)`。剩下的 9 条 `FAIL` 在两棵树里**逐条同名**，全部是同一件事：
`hello.wasm 8193 bytes > budget 8192 bytes`（`tests/budget.mjs:22` 的 `['hello.wasm', 8 * 1024]`）
带出的 `m3 budget` / `L29` / `L30` / `x64lang M4`。这是**基线既有项，不是本片引入**：两套产物
的 `build/hello.wasm` 都是 `8,193` B 且 sha256 同为
`1052e7c0503f29f8bd6a27b33fc61799adf4a4374aedf0e1c0993a7e9a2cfe78`，`budget.mjs` 一行没被本片
碰过；上一轮的 `/tmp/s6q_work/full_old.log:1406` 记的是同一条（本次套片后 `full_new.log:1407`、
套片前 `full_chainbase.log:1414`）。

**钉值：提升产物一位不动，但主机二进制动了**。两棵树 `build/` 下 **206 个 `*.wasm` 产物逐字节
相同（diff 0）**——本片不改发射路径，这一点实测成立。但 `src/x64/lift.c6:1045` 是
`#include "lift/tests.c6"`，本片给 `tests.c6` 新增的 `lf_test_fn_row` 与被改的三条断言**跟着进
`build/x64lang`**，于是主机二进制 `26,179,664` → **`26,182,672` B（+3,008）**；两次单独重跑
`build.sh` 的 sha 各自可复现（`6be2351f…` 与 `f5d07823…`）。所以 §3 那张钉值表（提升产物）
**不需要动**，而任何钉住 `build/x64lang` 本身 sha 的地方要按 `+3,008 B` 记账。

**如实写下的限制**：四条硬闸里本次只跑了第 3 道（单测，两棵树各 15 个套件）与 `tests/run.sh`
全量；静态产物、405 applet 逐字节、x87 语料三道闸本次**没跑**（本片不碰发射路径，故未重出）。
本轮另有 `c6c` 的 `c99-suite.sh -j 44` 在同时跑，抢 CPU——两份日志里唯一与判定无关的噪声是
冷启动 ms 一行的读数漂移，`ok`/`FAIL` 的条数与结论不受影响。

## 2. 构建

```sh
C6C=/tmp/c6v/superc/c6c/build/c6c-v2 PATH=/usr/bin:/bin sh build.sh
```

`C6C` 必须是带真实分配器的那版 c6c（`superc` 仓 `eae0b7d`，
见 `docs/c6c-runtime-free.md`）；用旧 c6c 构建会把"峰值 RSS"这件事测成假的。

## 3. 钉住的值（改了就说明有东西动了，必须解释）

| 项 | 值 |
|---|---|
| 静态单模块产物 | `42,215,477` B（S6p 之后；S6p 之前 `42,215,445` B、S6m 之后；S6m 之前 `42,215,441` B、S5f2 之后；26 片之前是 `42,203,967` B） |
| 静态产物 sha256 | `acb83c5575f62a0d55b1da8e590862a470a6c3cfa10ae64167374f51f059b11d`（S6p 之后，42,215,477 B）；沿革：S6p 之前 `113cb63655ed990c4a664ba5dfca72ebb31c3823e44eb971abecca4fea2efbc4`（S6m 之后，42,215,445 B）、S6m 之前 `43f6c48a…`（42,215,441 B）、S5f2 之前 `45e9b643…`（42,203,967 B）、S5g 之前 42,202,113 B / `7a6530ed…`（S5f 的重排），再之前 42,202,113 B / `fb2f5fa3…`。`d3-s5f-value-names` 没有动它（单模块时值命名返回 NONE，见 `docs/x64lang-s5-tcb-argv-plan.md` 4.2c） |
| `--stats` | 5 行，只有 `bytes=` 随产物大小走（`funcs=3921 … bytes=42215477 … unsupported_insns=0`；S6p 之前 `bytes=42215445`，S6m 之前 `bytes=42215441`，S5f2 之前 `bytes=42203967`） |
| guest `busybox --list` | `2,777` B、exit 0、字节不变（S5f/S5g/S5f2 三次都验过） |
| 峰值 RSS（静态 `--list`） | `98.7 MiB`（646.6 → 98.7 的收敛见 `docs/x64lang-lifter-memory.md`） |
| S3 fixture | `7,358` B、exit 7、stdout `42\n` |
| 动态真实对（镜像自带 busybox + libc） | `--survey refused=0`、`refused=0` 不变；lift `unsupported_insns=0`，产物 `32,640,342` B（S5f 值命名之后；之前 `30,370,505` B）。S5f2 之后同一 argv 再 +327,650 B：`busybox,echo,hello` `32,739,610 → 33,067,260` B、`busybox,--list` `32,739,598 → 33,067,248` B（两者的 guest 输出仍是 6 B / 2,031 B，逐字节不变）。S6m 再各 +4 B：`33,377,183` / `33,377,171` B（见下面 S6m 那条）。S6p 再各 +264 B（33 个 `fldcw`/`fldenv` 站点 × 8 B）：`33,377,447` / `33,377,435` B（见第 43 条） |

产物 sha 变化不一律是回归，要按"谁动了什么"读：

- **S5f**（`wl_push` 读序）只改语义，大小与 `--stats`/`--list` 不变 —— sha 变是重排。
- **S5g**（`cmovcc` 两臂都写）是真改了发射：`+1,854` B，可以逐笔对上（526 个 cmov
  站点：313 r32 / 213 r64、361 个函数、643 次调用、618 个 3 字节站点）。
- **S6**（IRELATIVE 在 guest 里跑解析器）**两个钉值都不该变**：静态 busybox 与
  alpine 那一对里 IRELATIVE 行都是 0，`wm_body_ifuncs` 在没有 IFUNC 行时一句不发，
  `wl_call_ifunc` 也不会被选中（没有 kind 1 的槽）。实测 `42,215,441` B / `43f6c48a…`
  与第 26 片相同，真实对 `bytes=33,377,167` 逐字节相同。
- **S4b2**（`fyl2xp1` 的 `x = -1` 分支）**静态侧一个字都不该变**：`objdump -d` 里静态
  busybox 的 `fyl2xp1` 站点数为 0，所以静态产物仍是 `42,203,967` B / `45e9b643…`。
  这一片若让静态 sha 动了，说明改到了别的路径，是真回归。
- **S5f 值命名**（`d3-s5f-value-names`）只改**多模块**的可达性走查：动态真实对
  `reachable 3860 → 4159`，产物 `30,370,505 → 32,640,342` B（+2,269,837，+7.47%），
  而静态单模块那一列三位一体——产物、`--stats` 五行、`--list` 字节——全不变。
- **S6b 模块几何**（`d3-s6b-unbounded-modules`）**静态侧一个字都不该变**：单模块
  `windows=7 mem_pages=484 modules=1`，`IMAGE_MAX` 只在镜像跨度 >16 MiB 时才可达，
  `link_assign_bases` 对 ≤16 MiB 的镜像仍给出 `MODULE_BASE + i*MODULE_SLOT`，
  `TLS_BASE` 仍是 0x20000000。实测 `42,215,441` B / `43f6c48a…`、真实对 2,031 B / 6 B
  逐字节相同；这一片若让静态 sha 动了，说明光标或 TLS 窗口被搬了，是真回归。
- **S5f2 setjmp 续点**（`d3-s5f2-setjmp-continuation`）是**唯一一片让静态产物动了的**
  （`+11,474` B，42,203,967 → 42,215,441，`45e9b643… → 43f6c48a…`），原因写得出来、
  也对得上账：它给"间接调用之后"补上了 `wb_pending_guard`，而单模块程序同样有内部重入点
  （静态 `--list` 是 `dispatcher=1165`），每一个间接调用点因此多一次 `global.get`+`if`
  的检查。代价是 `+11,474` B（+0.027%），行为零变化（`--list` 仍 `2,777` B、静态
  `sh -c 'echo hi'` 仍 exit 0 + `hi`），405/405 与十项单测都不动。动态真实对同理：
  `+327,650 B`（+1.0%），换到的是 `--lift-all` 下 `sh -c 'echo hi'` 从
  `0x10047ed9` reason 4 变成 exit 0 + `hi\n`（与原生逐字节相同）。
- **S6g 长符号名**（`d3-s6g-long-names`）**静态侧照旧一个字都不该变**：`x64.elf` 的
  `NAME_MAX` 是扫描上限（`str_at`/`dynstr_at` 返回指向 `Elf.raw` 的指针，不拷贝不截断），
  而 `ImportRef`/`Copy` 的定长名字段换成精确长度的堆字符串之后行反而更小
  （128 → 40、136 → 48 B），所以结构体只减不增。实测静态 `42,215,441` B / `43f6c48a…`、
  真实对 `33,377,167` / `ffd99df0…` 与 `33,377,179` / `74047c88…`、uya-agent
  `95,687,817` B / `be1007db…` 全部逐字节相同；这一片若让静态 sha 动了，说明名字的存储
  方式漏到了数据路径上，是真回归。
- **S6m 零长度**（`d3-s6m-zero-length`）是**第一片让每个软模式产物都动 `+4 B`** 的，也是
  唯一一片"动了所有软模式钉值、却完全不碰非软模式"的：3,952 个 body 里只有函数索引 5
  （`__w_xlate`，body #3 / 函数索引 5）从 177 变成 181 B，文件级是前缀 11,944 B 与后缀
  42,278,784 B 逐字节相同（后缀相对 `+4` 位移，即纯插入）、中间 1,184 → 1,188 B。所以静态 `plain`（`38,923,663` / `48fc7a51…`）与 `--lift-all`
  （`38,992,925` / `462d894a…`）**一位不动**，而 `--soft-mmu` 两条与真实对一对各 `+4 B`：
  `42,215,441 → 42,215,445`（`43f6c48a… → 113cb636…`）、`42,291,912 → 42,291,916`
  （`168a9796… → 026b7f24…`）、真实对 `33,377,179 → 33,377,183` / `33,377,167 →
  33,377,171`（两份 guest stdout 6 B / 2,031 B 逐字节不变）。**uya-agent 这一行不能按
  `+4 B` 读**：补丁自己的贡献确实是 `+4 B`（`96,571,789 → 96,571,793`），但
  `~/.local/bin/uya-agent` 这个**输入 ELF** 在 06:43 被换过（旧 ELF 已不在盘上，新的是
  `8,004,784 B / 7ad1a05e…`），所以旧钉值 `95,687,817` / `be1007db…` 从当前输入重不出来；
  新旧两个产物都 exit 0、stdout `uya-agent 1.1.0` 16 B、逐字节相同，这就是"它还是它"的证据。
  这一行同时改在 `web/x64-alpine/image/build-agent-image.mjs` 的那句注释里（`95,687,817` →
  `96,571,793`、`~91 MiB` → `~92 MiB`），因为它是全仓唯一一处把该值写进源码的地方；
  `build/parity/guest.wasm.stamp.json` 是 `build/` 下的产物（被 `.gitignore` 忽略），
  由工具自己重写，不是钉值。

产物大小只在**同一个 argv** 下可比：同一棵 25 片树，探针 argv 换成
`busybox,echo,hello` 时是 `32,739,610` B，与上表的 `32,640,342` B 差约 99 KB，两个数
都对，只是内嵌的初始进程镜像不同。跨 argv 比大小没有意义，要比就先固定 argv。

更要紧的是这一片把**默认路径的墙**真正推过去了：24 片时默认产物（不带 `--lift-all`）
跑 `busybox echo hello` 会在 `0x11041453` 撞 `reason 4`，25 片后同一对真实镜像
（镜像自带 busybox + 自带 libc）输出 `hello`、exit 0，且与镜像自带 busybox 用自带
`ld-musl` 原生跑出来的字节完全相同；`--list` 仍是 `2,031` B exit 0。

26 片把**下一道墙**推在了 `--lift-all` 那一侧：S5f 之后 `--lift-all` 跑 `sh -c 'echo hi'`
会打出 `hi` 再在 `0x10047ed9`（setjmp 续点）撞 reason 4；S5f2 之后同一 argv 是 exit 0 +
`hi\n`，与原生逐字节相同。**默认路径的墙（`0x10046d9d`）没动**，它是 `call *%rax`，值来自
非参数寄存器，属于 S5f 值命名明确不跟的形态（`docs/x64lang-direct-d3-plan.md` 9f.5）。

另外，`/tmp` 曾在本会话中被整棵清空（`/tmp/bb`、`/tmp/dynroot`、`/tmp/s5probe` 与最早
的构建树一起消失），所以 §3 里静态产物的钉值是**清空之前实测**的；之后只能用单模块
结构闸（`wm_value_entry` 在 `wm_nmod(img) <= 1` 时返回 `WBN_NONE`）复核它不该动。
要重测静态钉值，必须先把那个静态 busybox 重新取回来（`busybox:1.36.1-uclibc` 是本机
已有的镜像，它是这条闸的输入），否则拿另一个 busybox 量出来的数没有可比性。

## 4. 四条硬闸（每次落补丁都跑）

```sh
# 1) 静态产物 + 形状
build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o /tmp/bb.wasm
sha256sum /tmp/bb.wasm ; stat -c%s /tmp/bb.wasm

# 2) 405 applet 逐字节
X64LANG_BIN=build/x64lang node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8

# 3) 单测（c6c -test）
for m in wasm/module wasm/lower wasm/blocks wasm/encode wasm/flags wasm/alu lift link decode elf; do
  $C6C -I src -test src/x64/$m.c6 | tail -1
done

# 4) 语料（x87 的 0-ULP oracle）
node tools/x64lang/x87-golden.mjs check --vectors tools/x64lang/x87-golden.json --got <yours>
node tools/x64lang/x87-exact-golden.mjs check --vectors tools/x64lang/x87-exact-golden.json --got <yours>
```

另外两个**不是**本链owner的既有红灯，不要追：`make check-wasm-provenance` 在 `main` 上就红；
`check-pipe2` 需要 API key。第三个同类的既有红灯是 **`tests/budget.mjs` 的 `hello.wasm
8193 bytes > budget 8192 bytes`**（第 22 行 `['hello.wasm', 8 * 1024]`）：在 `main` `51efc9f`、
43 片链头、链头+S6q 三棵树上都实测存在（2026-12-08，两棵树的 `build/hello.wasm` 都是 8,193 B、
sha 同为 `1052e7c0…`；三份全量日志 `full_old.log:1406`、`full_new.log:1407`、
`full_chainbase.log:1414` 同一条），它还连带红 `m3 budget` / `L29` / `L30` / `x64lang M4`。
修预算是另一片的事，本链任何一片都不要顺手去压 `hello.wasm` 的字节。

## 5. 动态镜像这条线（目标本身）

```sh
# 真实镜像对：镜像自带 busybox + 镜像自带 libc，不重编任何源码
build/x64lang /tmp/dynroot/bin/busybox \
  --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 \
  --backend=direct --soft-mmu -o /tmp/dyn.wasm --stats
```

`--survey` 的 `refusal x87=` 是这条线的进度表：`9`（S4a 之前）→ `7`（S4b 之后）→
`2`（S4a′ 四条之后）→ `0`。每一步的"墙"记在 `docs/x64lang-s5-tcb-argv-plan.md` §3.4。

四条命令的验收闸是 `tools/x64lang/s5-four-commands.mjs`（`--self-test` 不需要 guest，
`--firmware <c6os-x64-alpine-image/1|/2>` + `--guest <wasm>` 需要）。它比较的是**镜像自己的
busybox**，所以探针/静态产物只能拿到 `FAIL` 并说明原因，不是工具坏。

页面侧同一份产物走 `c6os-x64-alpine-image/2`（`modules[]` + 条目），页面接受 `/1` 与 `/2`
（`docs/x64lang-dynamic-linking.md` §12.5），上传入口是页面上的 firmware 框。

### 5.1 任意命令（`--argv`，默认四条不变）

闸能跑的不仅是 §5.2 那四条：`--argv <逗号分隔的 argv>` 按给出顺序追加一行，`--label <名字>`
命名它在表里怎么显示（紧跟在它要命名的 `--argv` 后面；没有 `--argv` 的 `--label`、同一行第二个
`--label`、空名字都是 usage error）。两条腿跑**同一个 argv 向量**——容器里是
`/bin/busybox <argv...>`，guest 里是 `['/bin/busybox', ...argv]`——没有第二份映射可以走岔。

```sh
node tools/x64lang/s5-four-commands.mjs \
  --guest /tmp/dg3-out \
  --firmware /tmp/c6os-goal-acceptance/alpine_3.22/image.c6img.gz \
  --image alpine:3.22 \
  --argv busybox,echo,hello       --label 'echo hello' \
  --argv busybox,--list           --label '--list' \
  --argv 'busybox,sh,-c,echo hi'  --label "sh -c 'echo hi'" \
  --argv busybox,df,-h            --label 'df -h'
```

**引号规则**：值按 `,` 切分，每段**原样**使用——空格保留、不 trim、不反转义。所以带空格的参数靠
"把整个值交给 shell 引号"活下来：`--argv 'busybox,sh,-c,echo hi'` 切出来是 `busybox` `sh` `-c`
`echo hi` 四段（`echo hi` 是**一个**参数，这正是两条腿上 execve 看到的东西）。`,` 永远是分隔符，
所以参数本身含逗号时这个形式表达不了（§5.2 四条和目标四条都不需要）；空段（`a,,b`、尾逗号、
空值）按名字+下标拒绝，不静默丢掉——丢掉一段等于比较一条谁都没被要求跑的 argv。

不给 `--argv` 时就是 §5.2 那四条：向量、id、命令、表格形状都不变。显式行按原始合并字节比较
（`compare=bytes`），§5.3.1 的字段豁免仍然只属于计划里的 `uname -a` 那一行（`--argv uname,-a`
是字面比较，会如实因为宿主注入的字段而 `FAIL`）。显式行在 native 腿跑不起来（docker 自己拒绝、
超时）时该行是 `BLOCKED` + 原因，不是跳过、也不是 `PASS`。

## 6. 目标验收（一条命令）

`tools/x64lang/goal-acceptance.mjs` 是**目标本身**作为一条命令：从 `alpine:3.22` 镜像里取
它自带的 rootfs（镜像自己的 `/bin/busybox` 和 `/lib/libc.musl-x86_64.so.1`，不重编任何源码）
→ lift 成一个 direct 多模块 c6os wasm guest → **目标的四条命令**（`echo hello`、`--list`、
`sh -c 'echo hi'`、`df -h`）对 Docker 逐字节 → 页面路径（`/2`
容器 + `ImageFs` + `createRuntime`）上传并真的跑起来。

```sh
node tools/x64lang/goal-acceptance.mjs --self-test                    # 不需要 docker / guest / 网络
node tools/x64lang/goal-acceptance.mjs --image alpine:3.22 --dry-run   # 只打印计划与每条命令
node tools/x64lang/goal-acceptance.mjs --image alpine:3.22             # 真跑
```

lifter 默认是**仓库根目录下的 `build/x64lang`**（按工具自身文件位置解析，与当前目录无关；
§2 构建出来的就是它），可以用 `--x64lang <bin>` 或 `$X64LANG_BIN` 覆盖，优先级
`--x64lang` > `$X64LANG_BIN` > 默认。解析到的 lifter 不存在或不可执行时，第 2 行是
`BLOCKED` 并原样打出试过的路径和这两种覆盖方式，不是崩溃。镜像只用
**本机已有**的（`--no-pull`，工具不联网）。`--work` 目录默认保留，所以每行打印的命令都能
在仓库根目录直接复制重跑。

### 6.1 五个阶段（每个一行 PASS / FAIL / BLOCKED）

| 行 | 阶段 | 证什么 | 怎么证 |
|---|---|---|---|
| 1 | rootfs identity | rootfs 来自镜像，不是源码 | `tools/x64-docker-image.mjs` 打出 `/1` 容器；容器里的 `/bin/busybox`、`/lib/libc.musl-x86_64.so.1` 与**镜像自己**在容器里 `sha256sum` 出来的值逐字节相等（哈希每次运行现测，工具里没有常量） |
| 1b | source-built guard | 这对 ELF 就是镜像那对已 strip 的动态 ELF | 本工具自己解析 ELF：ELF64/x86-64、`PT_INTERP = /lib/ld-musl-x86_64.so.1`、`DT_NEEDED = libc.musl-*`、无 DWARF、无 `.symtab`；源码树（Makefile/CMakeLists.txt/src/.git…）直接拒 |
| 2 | lift | 真对能 lift，走**产品路径**（`--lift-all`），且不 refusal | `x64lang <rootfs>/bin/busybox --lib <rootfs>/lib/libc.musl-x86_64.so.1 --backend=direct --soft-mmu --lift-all --stats`，加同一行的 `--survey --stats`；打印 `refused=`、`unsupported_insns=`、产物大小与 sha256。`--lift-all` 不是额外开关，它就是**产品路径**：给页面打 guest 的 `tools/x64-docker-guest.mjs` 每个 lift 点都传 `--backend=direct --soft-mmu --lift-all`，所以用户从页面上启的就是这个产物；该行的原文点名这一点（`product path (--lift-all, the artifact tools/x64-docker-guest.mjs emits for the page)`），PASS 不会被读成对默认 walk 的断言。默认 walk（不带 `--lift-all`）仍会跑一遍并在同一段打印一行信息行（大小、`reachable=`、`sh -c 'echo hi'` 会在那里 trap），**不是**验收产物 |
| 3 | four commands | **目标的四条**命令与 Docker 比较（`echo hello`、`--list`、`sh -c 'echo hi'`、`df -h`），不是计划 §5.2 那四条；其中 `df -h` 由 **§5.3.2 通道**判定 | 驱动 `tools/x64lang/s5-four-commands.mjs`（镜像全量 `/1` 容器 + 上面那个产物），把目标四条作为四个 `--argv`/`--label` 按目标的顺序传进去（§5.1）；它的判定表原样打印，随后逐条打出子行（命令 / 判定 / 字节 / 退出码 / 原因）。**`df -h` 这一行不取闸的原始字节行**：闸的显式 `--argv` 行按设计只有 `compare=bytes`，而 native 是容器挂载命名空间的 65 行 / 6023 B、guest 是固件 ImageFs 的 67 B 表头，逐字节永远 FAIL。所以该行的判定来自 `tools/x64lang/s5-df-columns.mjs`（§5.3.2：67 B 表头逐字节 + 数值列/行集合按名字排除并打印理由），**两件事实都打字出来**——原始字节比较（`byte-only FAIL`，wasm 67 B vs native 6023 B）与通道判定（`PASS via §5.3.2`）——并点名通道是该行的决定者，原始 FAIL 绝不静默吞掉。判定：`echo hello`/`--list`/`sh -c 'echo hi'` 逐字节 PASS **且** df 通道 PASS 才是 PASS；任一 BLOCKED（含通道 BLOCKED）即 BLOCKED 并点名原因；通道 FAIL 即 FAIL。计划 §5.2 那四条（`ls /`、`cat /etc/os-release`、`uname -a`、`busybox --list`）仍是该闸自己的默认，直接调用它即可跑到 |
| 4 | page boot | 页面能上传并运行这个 guest | `tools/x64-docker-guest.mjs --firmware` 打出 `/2` 容器，再用页面自己的路径在 Node 里启动：`vfs.mjs` 的 `ImageFs` + `adapter.mjs` 的 `createRuntime({modules})`（与 `worker.js` 同一个调用），比较 stdout/exit |

默认 walk（不带 `--lift-all`）只为省体积：它仍缺两个"按值命名"的形式（非参数寄存器），所以 applet
dispatch 的 `sh -c 'echo hi'` 会在其中 trap；它由第 2 行作为信息行打印（大小 + `reachable=`），
**永远不是验收产物**，第 3 行前会拒绝没有 `--lift-all` 的产物。lifter 侧的工作在
`docs/x64lang-direct-d3-plan.md` 与 `docs/x64lang-s5-tcb-argv-plan.md`，本文不重述。

### 6.2 怎么读 BLOCKED 和 FAIL

- **BLOCKED = 这个阶段没跑成**：没有 docker、镜像不在本地、没有 x64lang、没有 c6os 内核
  wasm、没有 native 参照、子进程超时，或者 guest 一跑就 trap（那就什么都没比较）。
  它**不跳过硬塞成 PASS**，也不等于 FAIL。
- **FAIL = 跑了，断言为假**：字节不同、`refused≠0`、`unsupported_insns≠0`、
  stdout/exit 对不上、容器不是这个镜像、输入是源码树/本地编译的 ELF。lifter 的 refusal 是
  FAIL，并且带**它自己那行原文**——不改输入、不加绕过 flag。

最后一行是唯一退出码：**五行全 PASS 才是 0**，否则 1。

### 6.3 现状（2026-12-07，`x64lang 0.4.0-m3` sha256 `206f0cc9…`，路径 `/tmp/ch27/build/x64lang`）

`5/5 PASS，0 FAIL，0 BLOCKED，exit 0`——五行全绿，第 2 行 lift 的是**产品路径**的产物：

```
goal-acceptance: verdict — five rows, exit 0 only if all PASS
  1   rootfs identity     PASS     alpine:3.22 sha256:0d7a267c3bfe: /bin/busybox 6dcd5f0190e8f4b0… (808712 B) and libc 6600020aec4ea506… are the image's own bytes
  1b  source-built guard  PASS     busybox ELF64 x86-64, ET_DYN, interp /lib/ld-musl-x86_64.so.1, NEEDED [libc.musl-x86_64.so.1], build-id 34b42ef6…, stripped, 23 sections, no .debug_*; not a source tree
  2   lift                PASS     refused=0 unsupported_insns=0; artifact 33377176 B sha256 7830ce563dc1fff0… — product path (--lift-all, the artifact tools/x64-docker-guest.mjs emits for the page)
  3   four commands       PASS     3/4 PASS byte-for-byte vs alpine:3.22 (echo hello, --list, sh -c 'echo hi'); df -h PASS via §5.3.2 — decided by s5-df-columns (header identical; byte-only FAIL: wasm 67 B vs native 6023 B; value columns + row set excluded by §5.3.2)
  4   page boot           PASS     /2 container + ImageFs + createRuntime (/bin/busybox 33377152 B at that date — the shipped row is now 33,377,673 B / `1927207c…`, x64-docker-guest's --lift-all program image): `busybox --list` 2031 B exit 0, byte-identical to Docker
goal-acceptance: exit 0 — 5/5 PASS: the goal is proven
```

第 2 行同一段里还打印了默认 walk 的信息行，它**不参与判定**、也不会消失：

```
  default walk (no --lift-all): 33067257 B reachable=4159 — informational only, NOT the acceptance artifact: it is a size optimization that still cannot name two value-only forms in applet dispatch, so `sh -c 'echo hi'` traps there (lifter-side work: docs/x64lang-direct-d3-plan.md, docs/x64lang-s5-tcb-argv-plan.md)
```

第 3 行跑的是**目标的四条**，按目标顺序作为四个 `--argv`/`--label` 传给闸（§5.1），子行原样：

```
#  command              verdict  bytes   exit  cause
1  echo hello           PASS         6     0
2  --list               PASS      2031     0
3  sh -c 'echo hi'      PASS         3     0
4  df -h                FAIL        67     0  byte mismatch: wasm 67 B vs native 6023 B  [raw byte row only — the §5.3.2 channel below decides this row]
```

同一段里紧接着是 df 那一行的**两件事实**与决定者：

```
  df -h — both facts (one row, one verdict; the channel decides, the raw row is not swallowed):
    raw       byte-only FAIL: wasm 67 B vs native 6023 B   [s5-four-commands --argv busybox,df,-h]
    channel   PASS via §5.3.2 (header byte-identical; value columns + row set excluded by name)   [tools/x64lang/s5-df-columns.mjs]
    decider   PASS by s5-df-columns (§5.3.2) — the raw FAIL above is printed, never counted as this row's verdict
```

通道的证据（判定行 `PASS via §5.3.2: the header is identical and every difference is in the excluded
columns`）：`ok header 67 B identical`、`ok header-labels`、`ok native-shape 65 row(s)`、
`ok guest-row-provenance`；native 的 65 行是容器挂载命名空间 + 各挂载的 statfs(2)，guest 的
`/proc/mounts` 只有一行 `rootfs /`（busybox df 按设计跳过），所以数值列/行集合按 §5.3.2 排除，
表头逐字节比。

native 腿 `4/4 PASS`（`echo hello` 6 B、`--list` 2031 B、`sh -c 'echo hi'` 3 B、`df -h` 6023 B），
wasm 腿 `3/4` 逐字节 PASS，第四条 `df -h` 的原始字节行是 `byte-only FAIL`（67 B vs 6023 B），
它的判定按 §5.3.2 由 `tools/x64lang/s5-df-columns.mjs` 给出 `PASS via §5.3.2`。所以第 3 行的
`3/4 PASS` 是 **`echo hello` / `--list` / `sh -c 'echo hi'`** 三条逐字节行，df 由通道判定、
不混进这个计数，摘要本身也点名这件事，`3/4` 不会被读成"df 也逐字节通过了"。

第 4 行同样走 `--lift-all`（`x64-docker-guest.mjs` 打 `/2` 时传的就是
`--backend=direct --soft-mmu --lift-all --argv busybox`），所以第 3、4 两行现在说的是同一件事：
**产品产物**能跑目标的四条。两个数（第 2 行的 lift 产物、第 4 行的 `/2` 模块）
都是 `--lift-all` 的产物，但来自各自的 lift（第 4 行的是工具自己 lift 出来再打进 `/2` 的那个），
字节数略有差别，不能互相替代；第 4 行只证"页面能把 guest 上传并真的跑起来"，并拿第 3 行
`--list` 那一行的 native 字节做参照。默认 walk 的差距（33,067,257 B、`reachable=4159`、
`sh -c 'echo hi'` 在那里 trap）因此是唯一还留在产物规模优化上的账，而不是验收产物的一部分。

### 6.4 反面用例（同一条命令，当场说清楚）

- `--image busybox:1.36.1-uclibc`：第 1 行 `FAIL: /lib/libc.musl-x86_64.so.1 is absent from the
  container`（静态 busybox 没有 musl DSO），其余四行 `BLOCKED`。
- `--image nosuch/image:9`：第 1 行 `BLOCKED`（镜像不在本地，工具从不 pull），其余四行
  `BLOCKED`；不会静默换成别的镜像。
- `--firmware <从源码树打出来的容器>`：第 1 行 `PASS`（busybox 的字节确实就是镜像那 808712 B），
  第 1b 行 `FAIL: the rootfs top level is a source tree (Makefile, src)`，第 2/3 行 `BLOCKED`，
  exit 1——这正是"证明或精确证伪"。
- `--firmware <busybox 被改了一个字节的容器>`：第 1 行 `FAIL`，两个 sha256 都打出来
  （`ed41b62b…` 对镜像的 `6dcd5f01…`）。
