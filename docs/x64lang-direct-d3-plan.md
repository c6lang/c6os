# 直出后端 D3（program model）：分阶段施工计划

**目标**：让 x64lang 的直出 wasm32 后端（`--backend=direct`，纯 c6，不经过
LLVM IR / clang / wasm-ld / wasm-opt）能处理**带 `PT_INTERP` + `DT_NEEDED` 的动态
程序**——alpine:3.22 镜像自带的 `/bin/busybox` + `libc.musl-x86_64.so.1` 这类——
最终用零 clang 的产线跑出与 IR 链同样的 guest ABI。

**为什么现在做**：静态 busybox 的直出已经实测跑通（`unsupported_insns=0`，
43,040,503 B，`echo hello` / `--list` 404 行与 native 逐字一致 / `sh -c` 全通，
见 `docs/x64lang-dynamic-linking.md` §12）；唯独动态程序被 `src/main.c6::run_direct()`
按名拒绝（`--lib`、`--lib-path`、`--module`、`--rtld`、`--table-base`、`--program-module`），
所以只要目标程序是动态的，产线仍然必须回落到 IR+clang。

## 0. 现状锚点（lifter `main` `51efc9f`，以下行号为实测）

| 事项 | 现状 |
|---|---|
| 拒绝点 | `src/main.c6:1402`–`1412`：`--lib/--lib-path belong to the IR path's program model (D3)`、`--module/--rtld/--table-base describe IR loader metadata (D3)`、`--program-module is an IR-path link mode…` |
| 可复用的连接器 | `link_assign_bases` / `link_build_scope` 在直出分支里已经调用（`src/main.c6:1619`–`1626`）；`DT_NEEDED` 解析 `src/x64/link/deps.c6:263,324,398`；TLS 布局 `src/x64/link/tls.c6:63` |
| 多模块计划 | `lift_plan`（`src/x64/lift/dispatch.c6:959`）已按模块拼接函数，`PlanFunc.mod` 存在；`dispatch.c6:1020` 注释写明 "one module until D3" |
| 单 ELF 假设 | `WImage{Elf*}`（`src/x64/wasm/module.c6:299`）、`wm_layout`(:341)、`wm_exec_section_at`(:425)、`wm_bytes`(:440)、`wm_data_image`(:1327) 全部只认一个 ELF |
| 重定位 | `src/x64/wasm/*.c6` 里只有注释，引擎不存在 |
| 跨模块调用 | 直出模块自包含（`wm_fn_index:564`、`wm_fn_slot:580`）；IR 侧的形态是 `@x64_rtld_slot_*`（`src/x64/lift/dispatch.c6:27`–`49`） |
| 装载器元数据 | 直出只导出 `memory`/`_start`/`__w_win_table` + 2 个 global；IR 侧在 `src/x64/lift.c6:539`–`574` |
| 窗口表 | 可复用：`W_WIN_MAX=16`、≤16 MiB/模块（`module.c6:166`–`180`），动态程序只需要 7 行 |
| 寄存器/%fs | 直出模块用自己的 `fs_base` global 回答 `arch_prctl`（`module.c6:702`–`734`），**还没有人写 `%fs:0`（TCB）** |

估算：**1,500–2,500 行 c6**（主要在 `module.c6`/`lower.c6`），加上宿主侧装载器；
2–4 周。不是"接线"。

## 1. 分阶段（每阶段独立可验收，串行推进）

### S1 — 外壳：接受 `--lib`，产出多模块计划（不发射跨模块代码）

- **改动**：`run_direct()` 不再拒绝 `--lib/--lib-path`；调用 `load_libs` +
  `link_resolve_needed`（IR 分支现在就在做这两步）；`--stats` 增加
  `modules=<n> relocs=<n>`；跨模块发射仍拒绝，但错误改成具名缺口
  （`d3: multi-module emission not implemented (needs the guest-addr resolver)`）。
- **验收**：
  - `x64lang <动态busybox> --lib <libc.musl> -o /tmp/x.wasm --soft-mmu --stats`
    → 不再因 flag 报错，`--stats` 打印 `modules=2 relocs=<非0>`；
  - 静态 busybox 的直出产物**逐字节不变**（`--argv busybox,--list` 前后 sha256 相同）；
  - `tests/run.sh` 直出用例全绿。
- **风险**：`load_libs` 会把 DSO 的 `.text` 也交给 `lift_plan`，S2 之前必须只计划、不发射。

### S2 — 多模块镜像与地址解析

- **改动**：`WImage` 改成按模块索引（`wm_layout/wm_exec_section_at/wm_bytes/wm_data_image`
  接受 module id）；数据镜像按 base 拼接（等价 IR 侧的 `@x64_mod_<i>`）；函数按
  `PlanFunc.mod` 分派到各自模块的代码段。
- **验收**：多模块程序能发射，静态程序产物不变；`--survey` 对动态 busybox 报告
  每模块的 `direct/refused` 比例；`direct_host.mjs` 的四个 fixture 全绿。

### S3 — 重定位引擎（RELATIVE / GLOB_DAT / JUMP_SLOT）

- **改动**：为每个模块发射重定位表（`__w_reloc`），模块初始化时落地；PLT 槽位
  对应窗口/共享表；`R_X86_64_*` 只做 `link` 已解析的那几类，其余具名拒绝。
- **验收**：musl 的 `_start` 能跑到 `__libc_start_main`（当前报
  `R_X86_64_JUMP_SLOT … '__libc_start_main', which no module defines` 的早期失败消失）；
  `--stats` 的 `relocs=` 与实际表项数一致。

### S4 — 指令覆盖：把缺的指令补进后端（不是降级成警告）

- **政策（用户决定，2026-12-07）**：**表外指令一律硬错误，不允许警告/跳过/可达性白名单**。
  理由：静默降级会让缺陷沉到运行期，只有硬错误才能逼着后端及时升级。
- **补全规则（用户决定，2026-12-07）**：**发现不支持的指令就要补上**——每一条被
  `--survey` 或硬错误暴露出来的指令都进入待实现清单，逐条实现到 `refused=0`；
  不允许"这条反正没人走"的豁免。清单由 `tools/x64lang/direct-coverage-inventory.mjs`
  按镜像语料自动生成（每个 ELF 一条 `--survey`，按助记符聚合），作为 D4 的进度表。
- **实测缺什么**（对镜像自带的动态对 `busybox` + `libc.musl-x86_64.so.1` 跑
  `--survey`，全部 refusal 只有两类）：`xadd` 5 处；x87 13 处，反汇编确认是
  `f2xm1` 4、`fyl2x` 4、`fpatan` 4、`fyl2xp1` 1。
  **订正（S4 实测，见 §8.3）**：本节早先写"`fsqrt`/`fscale` 已支持"是错的——解码把整个
  `d9 f0..ff` 归成 `X87_TRANS_REG`（`src/x64/decode.c6:970`），直接后端对它整体按名拒绝，
  `fsqrt`/`fscale` 都在里面；libc 里该组共 17 个 long-double body，13 个进了 plan。
- **改动（用户决定：按 a 实现真模型，2026-12-07）**：`xadd` 真实现（**已落地**，
  位置订正：在发射路径 `src/x64/wasm/lower.c6`，不是只被单测引用的 `alu.c6`，见
  `d3-s4-xadd.patch` 与 §8.1）。x87 这一侧按**整组 `d9 f0..ff`** 做：其中
  `fsqrt`/`fscale`/`frndint`/`fprem`/`fprem1`/`fxtract`/`fdecstp`/`fincstp` 是**可精确
  计算**的（不需要超越函数模型，先做），`f2xm1`/`fyl2x`/`fyl2xp1`/`fpatan`/`fsin`/
  `fcos`/`fsincos`/`fptan` 走下面那个真 80-bit 模型。不发近似值、不 trap、不降级成警告。
- **参考标准（必须先钉死，否则"精确"没有定义）**：以 **80-bit 扩展精度、64-bit
  尾数、round-to-nearest-even 的合成结果**为准，黄金向量由 60 位十进制精度的
  `bc -l`（`e()`/`l()`/`a()`）生成后用 64-bit 尾数正确舍入。注意：真硬件对这四个
  指令**不是正确舍入**（SDM 只承诺约 1 ULP），所以模型与硬件的末位可能不同——
  这一点写进文档，不再声称"bit-exact with hardware"，而是"correctly rounded to
  64-bit precision"。
- **实现路径**：直出后端已经有 x87 状态模型（`src/x64/wasm/lower.c6` 的 `WX87Op`
  与 80-bit 寄存器组）和既有 helper 先例（`__w_flags`、`__w_xlate`）。按同样的方式
  发射一组数学 helper：80-bit 加/乘/除/开方（double-double，2×f64 ≈ 106 位有效位）
  → 参数规约 → `f2xm1`（exp2）、`fyl2x`/`fyl2xp1`（log2/log1p）、`fpatan`（atan2）
  内核 → 按 64-bit 尾数舍入。全部用 c6 直接发射 wasm 指令，不引入 clang。
- **分步**：S4a = 80-bit 存取/加乘除法核 + `f2xm1` + 黄金向量对拍；S4a′ = 整组里可精确
  计算的那批（`fsqrt`/`fscale`/`frndint`/`fprem`/`fprem1`/`fxtract`，各自都有真值可对：
  如 `fsqrt` 是正确舍入的平方根、`fscale` 是精确乘 2 的幂）；S4b = `fyl2x`/`fyl2xp1`；
  S4c = `fpatan`；S4d = 三角（`fsin`/`fcos`/`fsincos`/`fptan`）。每一步单独出 patch，
  验收各自的对拍报告。
- **不做**：近似值、`--allow-unsupported`、警告式降级、按可达性剪枝。
- **验收**：动态对 `--survey` 的 refusal 归零；`x64lang dyn --lib libc --soft-mmu -o
  dyn.wasm` 真的发射出文件；Node 宿主能启动到第一个运行期事件（把该事件精确定位，
  留给 S5）；每个内核都要有**逐位一致的对拍报告**——`f2xm1`/`fyl2x`/`fyl2xp1`/
  `fpatan` 各 N≥200 组输入，guest 里的 80-bit 结果与黄金向量逐位相同，报告里给出
  N、失配数（必须 0）和向量文件路径；静态 busybox 产物 sha 不变、D2 subset 32 ok。

- **黄金向量工具（S4a–S4c 共用，已就绪）**：`tools/x64lang/x87-golden.mjs`，纯 Node
  加 `/usr/bin/bc`，**不需要先构建 lifter**，因此各子任务可以在同一份向量上各出各的
  对拍报告；S4d 的三角指令不在当前向量里，需要时按同样的方式加四类输入。
  - `gen [--n 200] [--out tools/x64lang/x87-golden.json]`：四指令各 N 组输入（显式
    覆盖精确 2 的幂、1 的邻域、次正规输入/结果区、`f2xm1`/`fyl2xp1` 在 0 附近的
    相消输入、`fpatan` 的四象限与坐标轴及跨 ∓16382 量级的比值），一次批量
    `bc -l`（`scale=60`）求 `e()/l()/a()`，再在 BigInt 有理数上**精确**舍入到
    64-bit 尾数（RNE，含次正规/溢出边界）。随机输入用固定种子（`seed` 字段），
    两次 `gen` 产物逐字节相同。
  - `check --vectors … --got results.txt`：候选程序按向量顺序每行输出一个 80-bit
    hex，逐位比对后打印 `N=<n> mismatches=<k>` 与最多 10 条失配（输入、期望、实际、
    ULP 距离），`k>0` 退出 1。
  - `selftest`：72 条断言（RNE 的平局/进位、次正规与溢出阈值、编解码往返、
    `f2xm1(0.5)=√2−1`（整数平方验证）、π、π/2、π/4、3π/4 与 x87 `FLDPI` 常量一致等）。
- **向量文件 `tools/x64lang/x87-golden.json`**：800 行（四指令各 200），每行
  `{"op","in":[…],"out":…,"note"}`；`in` 的顺序是 `f2xm1:[x]`、`fyl2x:[x,y]`、
  `fyl2xp1:[x,y]`（两者都是 ST(0),ST(1)）、`fpatan:[y,x]`（ST(1),ST(0)，
  结果 = atan2(y,x) 弧度）。
- **80-bit hex 布局（20 个 hex 字符）**：`0x` + `(sign:1)(exp:15)(mantissa:64)`，即前
  4 个 hex 是 `(sign<<15)|biased_exp`，后 16 个 hex 是**带显式整数位**的 64-bit 尾数；
  bias = 16383；`E>=1` 时 `value = (-1)^s·M·2^(E-16446)`，`E=0` 时
  `value = (-1)^s·M·2^-16445`（次正规，最小次正规 = `0x00000000000000000001`）；
  `E=0x7fff` 且 `M=0x8000…` 为 ±∞，其余为 NaN。例：1.0 = `0x3fff8000000000000000`，
  `√2−1` = `0x3ffdd413cccfe7799211`。
- **对拍口径**：目标是"正确舍入到 64-bit 精度"（本文档 §S4 第一条），**不是**与硬件
  逐位相同——真机只保证约 1 ULP。按本文档的策略报告：溢出→±∞（向量里有 4 条这样的
  行，模型必须真的给出 ±∞）、下溢→0 **且保留符号位**（负结果是 -0，向量里有 8 条）、
  次正规结果照常逐位比对（向量里有 12 条）、RNE 平局取偶。

### S5 — TCB 与 argv

- **改动**：初始化 `%fs:0` 的 TCB（`arch_prctl` 已有 `fs_base`）；`--argv` 对动态
  入口同样烘进初始栈。
- **验收**：musl 的 `__stack_chk_guard` GOT 槽读到非 0（IR 侧的 G1 缺口在直出侧
  同源）；`echo hello` 通过。

### S6 — 端到端：镜像自带的动态 busybox

- **验收**（全部零 clang，`PATH` 里没有 clang）：
  1. `x64lang <image>/bin/busybox --lib <image>/lib/libc.musl-x86_64.so.1 -o bb-dyn.wasm --soft-mmu --stats`
     → `unsupported_insns=0`，`modules=2`；
  2. `echo hello` / `--list` / `sh -c 'echo hi'` / `df -h`（宿主提供文件系统时）与
     Docker `alpine:3.22` 逐字一致；
  3. `tools/x64-docker-guest.mjs` 的产物与页面都能启动它。

## 2. 与其它工作的关系

- **不阻塞**：动态 boot 的 IR 路修复（`tools/x64lang/patches/{tls-tcb,dyn-fnpointer-seed,
  loader-seed-musl-dso-list,native-argv0}.patch`）继续独立推进；D3 完成后它们只作为 IR 路的记录。
- **顺序依赖**：S1→S2→S3→S4→S5→S6 严格串行（同一批文件），不要并行开两个阶段的工人。
- **体积是第二道坎**：静态直出 43.0 MB（gzip 3.5 MB）对 11.35 MB（gzip 1.83 MB），
  动态程序只会更大。S6 之后必须先做体积优化（文档 `docs/x64lang-wasm-backend.md`
  的 D5：outline 软 MMU、窗口免翻译、常量折叠），否则页面下载不可接受。

### 2.1 为什么"直出应当更小"今天不成立（实测对齐，2026-12-07）

设计文档的"约 6x 小"是相对**当时**那个 IR 产物说的：`docs/x64lang-wasm-backend.md`
钉的基线是 `run-Et7xxG/guest.wasm` 43,130,864 B（318,738 指令 → 135 B/指令）。
今天的三个数放在一起才说得清：

| 产物 | 字节 | 指令数 | B/指令 | gzip -9 |
|---|---:|---:|---:|---:|
| 设计基线 IR（2026-12-05 前后） | 43,130,864 | 318,738 | 135 | — |
| **现在发布的 IR**（`busybox-sh-uya.wasm`，`e2edd99d…`） | 11,346,777 | 273,379 | **41.5** | 1,831,681 |
| **现在的直出**（静态 busybox，`--soft-mmu`） | 43,040,503 | 273,379 | **157.4** | 3,508,346 |
| 设计给直出的投影 | 6.5–8.1 MB | — | **9.4–20.2** | — |

也就是说：IR 链从 135 B/指令优化到 41.5 B/指令（`-Oz` + mem2reg + outline），
直出实现却停在 157 B/指令——**比它自己的投影差 8–16×，比今天的 IR 差 3.8×**。
原因是明确的，且都属于 D5 而不是 D3：

1. 直出不经过任何优化 pass（不走 IR，就没有 `clang -Oz`，也没有 post-link 优化）；
2. `--soft-mmu` 把地址翻译**内联**在每个访存点（设计要的是 outline 成 `noinline`）；
3. 每条 x86 指令都带着 spill/reload 的 wasm 取值序列；
4. 标准后处理也还不通：`wasm-opt -Oz`（binaryen 120）在 function 3918 直接
   `Fatal: error validating input — all used types should be allowed`（4 s 失败），
   所以"拿 binaryen 补一刀"之前，模块的类型用法要先过验证器。

**逐指令差距不是 MMU 造成的**（实测把两个变量分开）：同一份静态 busybox，
1:1 模式 39,703,543 B、`--soft-mmu` 43,040,503 B —— 软 MMU 只占 8%。真正的
大头是逐指令 lowering 本身。用同一个 fixture（`dblshift`，3,085 条 x86）对照
原型 `/tmp/directwasm`（WAT → `wasm-opt`，GPR 全常驻 wasm local、慢路径 outline
成 `slow()`、**没有** MMU）：

| 同一 fixture | 字节 | B/指令 |
|---|---:|---:|
| c6 直出（`--soft-mmu`） | 247,129 | **80.1** |
| 原型直出（无 MMU，`wasm-opt` 装配） | 28,877 | **9.4** |

8.5× 的差距在 13 条指令的 `sumloop` 上更大（4,369 B 对 263 B，固定开销主导）。
也就是说：设计里 9.4–20.2 B/指令的投影来自**一个没有 MMU、慢路径 outline、还过
了一遍 binaryen 的原型**，c6 发射器要谈"比 IR 小"，先得把逐指令形态压到原型
那一档（GPR 常驻 local、慢路径不内联、可选 `-Oz` 后处理），MMU 怎么 outline 只是
其中一环。

**原型对完整 busybox 的复现**（2026-12-07，用盘上还留着的 `/tmp/directwasm`）：
`node emit.mjs out/busybox.dis` 跑通（`emit_rc=0`，覆盖 228,556 / 260,763 条），
产出 WAT **22,730,409 B**；用它的 fixture 实测 WAT→wasm 比 0.122–0.153 外推，
装配后约 **2.8–3.5 MB**。这只能当**下界**：那个模块 12.4% 的指令走共享的
`slow()` 占位（一条 call 了事），而且没有 MMU（guest 地址 1:1）。真实实现要补上
这 12.4% 的逐指令 lowering 和地址翻译，体积会往上走，但落在 11.35 MB 以内的
可能性仍然很大——**"直出比 IR 小"作为目标是可信的，今天 43 MB 的发射器只是还没
长成那个形态**。注：`wasm-opt` 对 22.7 MB WAT 的一次装配在 900 s 内没跑完，
所以 2.8–3.5 MB 是按比例外推、不是实测二进制，留给 D5 复核。

结论：**D3 负责"能跑动态程序"，D5 负责"比 IR 更小更快"**；两者之间还夹一个
"模块先过 wasm 验证器"的前置项。S6 的验收不包含体积目标，页面默认产物在 D5
完成前仍是 IR 链。

### 2.2 优化该从哪里下手（2026-12-07 实测，`/tmp/bbcheck2.wasm` 对 shipped IR）

先把"大"拆开（`node` 直接读 wasm 段表）：

| 产物 | 文件 | code | data | elem | 代码 B/指令 |
|---|---:|---:|---:|---:|---:|
| 直出（静态 busybox，`--soft-mmu`） | 43,040,452 | **41,893,222 (97.3%)** | 1,135,242 (2.6%) | 7,717 | **153.2** |
| 发布中的 IR（`busybox-sh-uya.wasm`） | 11,346,777 | **10,690,681 (94.2%)** | 650,209 (5.7%) | 2,336 | **39.1** |

31.7 MB 的 guest 内存镜像**不在文件里**（宿主按窗口表清零），所以这不是数据段问题，
是**纯代码**问题：每条 x86 指令要吐 153 B 的 wasm。

再试"后处理补一刀"（`wasm-opt` 的验证器目前拒这个模块，用 `--no-validation` 绕过）：

| 配置 | 原始字节 | gzip -9 |
|---|---:|---:|
| 不优化 | 43,040,452 | **3,508,319** |
| `-Oz` | 35,776,578 (−16.9%) | 4,699,744 (**+34%**) |
| `-Oz --converge` | 35,721,959 | — |
| `-O2` / `-O3` | 38,037,115 / 36,059,320 | — |

**对页面来说 `-Oz` 是负优化**：raw 小了 17%，gz 大了 34%——直出代码里大量重复片段
本来就被 gzip 压得很狠，binaryen 把重复打散后 gz 反而涨。`-Oz` 的产物仍然能跑
（`--list` 404 行与 native 逐字一致），所以它适合"raw 体积/解析时间"的场景，不适合
我们的下载链路。**KPI 定成 gzip 字节 + 每条 x86 指令的 wasm 操作数**，不是 raw。

按预期收益排序（每一条都要单独量 gz，不达标就回退）：

0. **data 段不重发 `.text`**：直出的 data 段是 1,135,242 B，而 ELF 文件本身是
   1,145,088 B（= 99.1%），且段内只有 11.4% 是零——也就是说它把**整个 ELF（含可执行
   段）**又当数据发了一遍；IR 只发 650,209 B。guest 内存本来由窗口表清零，只有
   `.rodata`/`.data`/`.bss` 需要初始化。预期 raw −0.48 MB、gz −0.4 MB（直出 gz 的
   约 12%），是最便宜的一步，先做。
1. **guest 状态进 wasm globals，取消 call 边界 spill**（`src/x64/wasm/lower.c6:43`：
   现在每次 call 把 16 个 GPR 存进 136 B 的线性内存 state block、entry 再读回）。
   busybox 有 23,572 次 call，这是每个调用点约 30 条访存指令。globals 是实例级、
   call 不会破坏它们，语义与"共享 CPU 状态"完全一致。**预期最大**。
2. **flags 用 1–2 个 global 承载**（现在 lazy 状态要存 4 个字），每个 flag 生产者
   降到 1–3 条 wasm 指令。
3. **控制流按"guest 函数"发射，而不是按 block 发射**：现在 `dispatcher=1165`、
   `blocks=19737`、`funcs=3921`，每个 block 自带函数体/dispatch 开销；可规约的 CFG
   直接发结构化 `block`/`loop`/`if`，只有不可规约的（`cfgs_irreducible=258`）走
   `br_table` 调度。
4. **复用临时 local / `local.tee`**，去掉 `local.get`+`local.set` 往返。
5. **outline 软 MMU**（`__w_xlate`）：raw 上限 8%（1:1 39,703,543 vs soft 43,040,503），
   gz 收益更小；它的价值在 i-cache 和解析时间，按第 5 优先级做。
6. **自建 peephole**（不依赖 binaryen）：`const` 折叠加法、删死 `local.set`、合并
   相邻访存偏移。
7. 最后才考虑 `wasm-opt -Oz`，并且只用于 raw/桌面场景（gz 指标下它 +34%）。

验证方式：每条改动都用同一份静态 busybox（`--argv busybox,--list --soft-mmu`）产出
报告——raw/gz/B 每指令/段表/`--survey` 覆盖率，跑四个命令（`echo hello`、`--list`、
`sh -c echo hi`、`df -h`）与 native 比对，并用 Node 宿主计时（速度 KPI 用
`--list` 与 `sh -c` 的 wall time）。**gz 不降的就是失败改动**。

## 3. 交付方式（本仓库约定）

- 每个阶段产出 `tools/x64lang/patches/d3-s<N>-*.patch`（`diff -Naur`，对 lifter
  `main` `51efc9f` 的干净副本 `-p1` 可应用），并附一条可复现的验收命令；
- 本仓库**不直接改** lifter 仓；工人在 `/tmp` 的快照副本里改、在快照里测；
- 每阶段验收命令必须能在 `PATH` 无 clang 的环境下跑通（除 S6 明确要宿主文件系统）。

## 4. 风险与止损点

| 风险 | 止损 |
|---|---|
| 单个阶段超出预估（尤其 S2/S3） | 每阶段先交"能拒绝、不静默出错"的最小增量，再补实现 |
| 产物体积继续膨胀 | S3 前先测一次 `--soft-mmu` 的 gzip 体积曲线；超过 6 MB gz 就先做 outline |
| 直出与 IR 的 ABI 分叉 | 每阶段用同一 fixture 跑两条后端，逐字节比较 stdout/exit code，不一致即回退 |
| 页面上线压力 | 页面默认仍用 IR 产物；直出产物只走 `?guest=` 覆盖通道，直到 S6 通过 |

## 5. S1 实测（`tools/x64lang/patches/d3-s1-libs.patch`，基线 `51efc9f`）

以下全部是对 lifter `main` `51efc9f` 快照副本的实测输出（`PATH=/usr/bin:/bin`，
clang 在 `/usr/lib/llvm-19/bin`，该 PATH 够不到它）：

| 验收 | 命令 / 事实 |
|---|---|
| 动态程序过 flag 关 | `x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 -o x.wasm --soft-mmu --stats` → `x64lang: stats backend=direct modules=2 relocs=1540` + `x64lang: d3: multi-module emission not implemented (needs the guest-addr resolver)`，exit 1，`x.wasm` 未创建 |
| `relocs=` 与 IR 同源 | 同一输入 `--backend=ir --stats` → `modules=2 relocs=1540`；直出的 `relocs=` 就是 `lf_count_rows`（`lift/relocs.c6:133`）数出的 `@x64_reloc_*` 行数，只是计划期算、不发射 |
| 单模块逐字节不变 | 静态 `/tmp/bb/busybox --argv busybox,--list --soft-mmu`：改前改后 sha256 均 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`（43,040,452 B），`unsupported_insns=0`，新行 `modules=1 relocs=0` |
| `--lib-path` 亦可 | `--lib-path /tmp/dyn`（不给 `--lib`）同样 `modules=2 relocs=1540`，说明 `link_resolve_needed` 的 `$ORIGIN`/`--lib-path` 解析在直出侧已生效 |
| `--survey` 需要 S2 | 放开限制实测：`x64lang: /tmp/dyn/busybox: a function is outside every executable section`（`WImage{Elf*}` 只认主 ELF），因此改为具名拒绝 `x64lang: d3: multi-module survey not implemented (needs the per-module image)` |
| 四个 fixture 全绿 | D2 直出四例（hello/sumloop/aluops/callind，即 `tests/run.sh:5284`–`5295` 的 `d2_case` 组）：32 ok，且四个 `.wasm` 与改前 lifter 产物 sha256 完全一致 |
| 单元测试 | `c6c -I src -test src/x64/lift.c6`：改前改后均 `512 test(s), 0 failure(s)` |

S2 起手点（实测到的具体缺口）：`src/x64/wasm/module.c6:299` 的 `WImage{Elf *e}`
要按模块索引；`wm_layout`(:341) 的 image 行只有一行；`wm_exec_section_at`(:425)、
`wm_bytes`(:440)、`wm_data_image`(:1327) 都按单个 ELF 取值。`lift_plan` 侧已把
`PlanFunc.mod` 填好（`src/x64/lift/dispatch.c6:1029` 那个拼接循环），不需要再改。

## 6. S2 实测（`tools/x64lang/patches/d3-s2-modules.patch`，基线 `51efc9f` + `d3-s1-libs.patch`）

以下全部是对 lifter `main` `51efc9f` 干净副本（先 `patch -p1 < d3-s1-libs.patch`，
再 `patch -p1 < d3-s2-modules.patch`，`sh build.sh` 通过）的实测输出。
`PATH=/usr/bin:/bin`，clang 在 `/usr/lib/llvm-19/bin`，该 PATH 够不到它；只有第 3 行的
D2 子集需要 IR 参考链，那一条在带 clang 的 PATH 下跑。

| 验收 | 命令 / 事实 |
|---|---|
| 多模块镜像成立 | `WImage` 变成按模块索引（`src/x64/wasm/module.c6` 的 `mod[]/modbase[]/nmod`，`WFunc.mod` → `WFnState.mod`），`wm_layout` 每个模块加一行 `W_WIN_KIND_IMAGE`（基址取 `link_assign_bases` 的 `m->base`），`WMem.mod_host[]` 让每个模块的数据镜像落在自己那一行；`wm_bytes/wm_exec_section_at/wm_decode` 按 `mod` 取该模块 ELF。地址换算是 `elf_vaddr = image_base + (guest_addr - base)`，即 `lift/discover.c6:8` 的逆；单模块 ET_EXEC 两侧 base 相等、位移 0 |
| 动态程序：发射走到第一个没有 body 的分支 | `x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 --soft-mmu -o dyn.wasm --stats` → `x64lang: stats backend=direct modules=2 relocs=1540`，然后 `x64lang: /tmp/dyn/busybox: emission stopped in module 0 'busybox' at 0x0000000010006ed1: jump target is neither a block of this function nor a lifted function` + `x64lang: d3: the remaining gap is the .plt alias: …(src/x64/wasm/blocks.c6:843 wb_tail)…`，exit 1，`dyn.wasm` 未创建（`write_direct_path` 在整模块完成后才打开文件） |
| 单模块逐字节不变 | 静态 `/tmp/bb/busybox --argv busybox,--list --soft-mmu`：sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`（43,040,452 B），`unsupported_insns=0`，`windows=7`，`modules=1 relocs=0`；与 S1 逐字节相同 |
| 四个 fixture 全绿 | D2 直出四例（hello/sumloop/aluops/callind）：**32 ok**，且四个 `.wasm` 与 S1 的产物逐字节相同（`afc1e0ed2d67a18e`/`b86f3f634558a2ee`/`260d487fbe7fd76f`/`8e54788fa062f0b6`） |
| `--survey` 每模块报数 | 同一动态输入 `--survey`：`survey backend=direct plan=1916 reached=1813 emitted=1916 … refused=30 …`，然后 `survey module=0 name=busybox plan=78 reached=34 emitted=78 refused=2`、`survey module=1 name=libc.musl-x86_64.so.1 plan=1838 reached=1779 emitted=1838 refused=28`、`survey refusal x87=13`、`survey refusal xadd=5`；静态程序的聚合行与 S1 一字不差（`plan=3932 reached=3916 emitted=3930 … first_refusal=0x0000000000000000`） |
| 1:1 多模块的具名拒绝 | 去掉 `--soft-mmu`：`x64lang: d3: a multi-module program needs --soft-mmu: module 1 is placed at MODULE_BASE 0x10000000 (src/x64/link.c6:65), outside the 1:1 shape's 453 pages (src/x64/wasm/module.c6:W_GUEST_PAGES)`，exit 1，`modules=2 relocs=1540` 仍打印，无产物 |
| 单元测试 | `c6c -I src -test src/x64/wasm/module.c6`：186 test(s)，PASS 集合与 S1 完全相同（两个软 MMU 布局用例改传 `&WImage`，语义不变）；`c6c -I src -test src/x64/lift.c6`：`512 test(s), 0 failure(s)` |
| 补丁本身 | 在全新 `51efc9f` 副本上 `patch -p1 < d3-s1-libs.patch` 再 `patch -p1 < d3-s2-modules.patch` 均干净应用（2 文件，+402/−102），`sh build.sh` 通过，`src/` 与施工树逐文件相同 |

S3 起手点（实测到的具体缺口）：

- 重定位引擎仍然不存在：`src/x64/wasm/*.c6` 里只有注释；`Plan.relocs=1540` 行是
  `lf_count_rows`（`lift/relocs.c6:133`）算出来、没人发射的。每模块的重定位表应当挂在
  `WImage.mod[]/modbase[]` 和 `WMem.mod_host[]` 旁边（`wm_program_into` 末尾的数据段循环
  就是了：现在每个模块只发 PT_LOAD）。
- **第一个硬阻断是 `.plt` 别名，不是重定位本身**：`_start` 在 0x6f05 用
  `jmp 6020 <__libc_start_main@plt>` 尾跳 PLT stub，而 stub 永远没有 body —— 别名只喂
  `lf_emit_plt_aliases`（`lift/dispatch.c6:393`，由 `lift/plt.c6:60 lf_plt_alias_add` 填），
  进不了 `Plan`。直出因此在 `src/x64/wasm/blocks.c6:843` 的 `wb_tail` 报硬错（这是对的：
  换成 reason-4 trap 会把启动期失败伪装成运行期失败）。S3/S4 要么把别名带进 `Plan`，
  要么把 stub 提升成函数（那时 `jmp *GOT(%rip)` 需要 JUMP_SLOT 行先落地）。
- libc 那 1779 个"可达"函数是靠 `wm_mark_data_ptrs` 的 RELATIVE 平移（`shift = modbase −
  image_base`）拿到的，属于重定位模型的近似；S3 落地 `@x64_reloc_*` 之后这段应交给真表。
- 30 个 survey 拒绝（x87=13、xadd=5）在 libc 自己的 body 里，是 D4 的指令覆盖缺口；
  重定位通了之后它们才是动态程序能否启动的下一个拦路点（S6 之前必须清零）。

## 7. S3 实测（`tools/x64lang/patches/d3-s3-relocs.patch`，基线 `51efc9f` + `d3-s1-libs.patch` + `d3-s2-modules.patch`）

以下全部是对 lifter `main` `51efc9f` 干净副本按 S1 → S2 → S3 顺序 `patch -p1`、`sh build.sh`
通过之后的实测输出。`PATH=/usr/bin:/bin`（clang 在 `/usr/lib/llvm-19/bin`，该 PATH 够不到
它，所以"直出不需要 clang"这一定性仍然成立）；动态 fixture 本身由宿主 clang 编出，只有第 6
行的 D2 子集需要 IR 参考链，那一条在带 clang 的 PATH 下跑。

### 7.1 做了什么

- **`.plt` 别名进 `Plan`**：`struct PlanPlt`（`src/x64/lift/driver.c6:354`）带 `stub/target/
  slot/mod/kind/name`。`lf_plan_plt_stubs`（`src/x64/lift/plt.c6:309`）扫 `.plt*` 里 `ff 25`
  的存根、按 `stub+6+disp` 换出 GOT 槽、再和 `slot == r->offset` 的 JUMP_SLOT/GLOB_DAT/
  IRELATIVE 行配对（CET 的 `.plt.sec` 存根地址是 `jmp-4`），`lf_plan_plt_add`（:259）按
  `lf_plt_lookup` 的答案给出 `kind`：0 定义在某个 body 里、1 IFUNC、2 运行期蹦床、3 未解析
  弱符号、4 导入。`lf_plan_plts`（:355）按 JUMP_SLOT+GLOB_DAT+IRELATIVE 的行数开表。发射侧
  的 `wl_branch_slot`（`src/x64/wasm/lower.c6:4023`）就是 `wl_find_fn` 加这张表，`wb_tail`
  （`src/x64/wasm/blocks.c6:835`）和 `WD_CALL`（`src/x64/wasm/lower.c6:8794`）都先问它：
  kind 0 继续查函数序号，kind 3 走原有"地址 0 → trap"的路，其余按名拒绝。S2 那条硬错
  （"jump target is neither a block of this function nor a lifted function"）因此整类消失。
- **重定位引擎**：`lf_plan_reloc_row`（`src/x64/lift/relocs.c6:296`）把每一行交给
  `x64.link.reloc_value`，再把答案落成 `PlanReloc{addr,value,mod,width}`
  （`src/x64/lift/driver.c6:318`）：`R_X86_64_RELATIVE` 得到 `m->base + addend`（addend 是
  链接期 vaddr，要加基址位移），`R_X86_64_GLOB_DAT`/`JUMP_SLOT` 得到 `S`（已经是 guest
  地址）。GOT 槽指向函数时那个 `S` 就是函数序号对应的 guest 地址，指向数据时就是 DSO 的
  guest 地址 —— 两种情况同一行、同一种写入，不需要分叉。`RK_NONE`（GOTPCREL 家族）不写：
  它的位移留在指令里，它指的槽由自己的 GLOB_DAT/JUMP_SLOT 行负责。`lf_plan_relocs`（:378）
  与 `lf_plan_copies`（:414）合成 `lf_plan_load_time`（:447），由 `lift_plan` 在
  `lf_build_dispatch` 之后调用（`src/x64/lift/dispatch.c6:1025`）。
- **应用点：模块启动、`_start` 之前**：`wm_body_load_time`（`src/x64/wasm/module.c6:1361`）
  在 `wm_body_wrapper` 的 `call` 之前把每一行发成 `i32.const host; i64.const value;
  i64.store`（4 字节行换成 `i32.const`+`i32.store`），再发 COPY 的 load/store 对；顺序和 IR
  链的 `@x64_apply_relocs` → `lf_emit_copies` 一致。host 偏移由 `wm_slot_host`（:1326）算，
  用的是 `wm_data_image` 给同一模块 PT_LOAD 用的那套映射（软 MMU 下是
  `mod_host[mod] + (addr - base)`，1:1 下是 `elf_vaddr`），并且在这里检查区间：落在自己
  模块镜像之外的行是具名拒绝，不会写进别的窗口。
- **具名拒绝**：`R_X86_64_IRELATIVE`、`RK_CODE_FIXUP`（可执行段里的行）、dlopen/dlsym 家族
  符号、非 4/8 的宽度都按"模块 + 类型名 + 地址 + 符号/解析器"拒绝，不静默写 0。类型的
  可读名字走 `src/x64/link/model.c6:194` 新开的 `link_type_name`，和 IR 链同一张表。

### 7.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **动态 fixture 能发射、能启动** | 宿主 clang 造 `/tmp/d3s3/fix/`：`libdso.so`（14,080 B）导出 `int dso_answer(void){return 42;}` 与 `int dso_marker=7`；`fixmain`（13,456 B，`-nostdlib -pie -O1`）的 `_start` 调 `dso_answer@plt`、读 `.data.rel.ro` 里的指针 `msg`（`R_X86_64_RELATIVE`）、读 `dso_marker`（`R_X86_64_GLOB_DAT`）。`x64lang fixmain --lib libdso.so --soft-mmu -o fix.wasm --stats` → `modules=2 relocs=3 copies=0 plts=1`，6,655 B；`node tests/direct_host.mjs fix.wasm --expect-exit 7` → `exit code 7`、stdout `42\n`。三条行各司其职：RELATIVE 供出 `"42\n"` 的地址，JUMP_SLOT/PLT 别名走到 DSO 的 body（打印 42），GLOB_DAT 供出 DSO 的 `dso_marker`（退出码 7）——任何一条没落地都会以错值或错退出码暴露 |
| **真动态对：过了别名与重定位两关，停在 D4 的指令面** | `x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 --soft-mmu -o dyn.wasm --stats` → `modules=2 relocs=1540 copies=7 plts=7`，然后 `x64lang: /tmp/dyn/busybox: 0x00000000110541e7 [d9 f3] x87 unsupported by the direct backend`，exit 1，`dyn.wasm` 未创建（`write_direct_path` 仍在整模块完成后才开文件）。0x110541e7 是 libc 的 `atan2l+8`（vaddr 0x10541e7，`d9 f3` = `fpatan`）——**下一个缺口是 D4 的指令覆盖，不是重定位/别名** |
| `copies=`/`plts=` 与 readelf 对得上 | busybox：7×COPY + 378×GLOB_DAT + 1×JUMP_SLOT；libc：15×GLOB_DAT + 6×JUMP_SLOT → `copies=7`、`plts=7`（=1+6，每个 JUMP_SLOT 一个存根）。`relocs=1540` 与 S1/S2 一字不差：直出侧只把 `lf_count_rows`（`lift/relocs.c6:133`）已经数好的答案拆成"落成 store 的"和"不发射的"，没有重算，两个后端的 `relocs=` 仍然是同一个模型数 |
| **survey 少掉的 12 条拒绝正是指令无关的那类** | 同一对 `--survey`：`refused` 从 S2 的 30 降到 18，`survey module=0 … refused=2 → 0`、`survey module=1 … refused=28 → 18`，直方图仍是 `x87=13`、`xadd=5`（13+5=18）。也就是说 S2 里那 12 条非指令拒绝（`.plt` 别名）全部变成了能发射的 body，剩下的 18 条全是 D4 的指令面 |
| IRELATIVE 按名拒绝（实测） | `-O0` 的 IFUNC 程序（`/tmp/d3s3/fix2/ifu0`，`.rela.plt` 里一条 `R_X86_64_IRELATIVE`）→ `ifu0: R_X86_64_IRELATIVE at 0x0000000010004000 (resolver at 0x00000000100010a0): the direct backend runs no IFUNC resolver, so the slot has no value yet (…@x64_apply_ifuncs)`，exit 1，无产物。本批次的 busybox/libc 两个程序里没有 IRELATIVE 行，所以这条是专门的探针 |
| 单模块逐字节不变 | 静态 `/tmp/bb/busybox --argv busybox,--list --soft-mmu`：sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`（43,040,452 B）、`windows=7`、`unsupported_insns=0`、`modules=1 relocs=0 copies=0 plts=0`，与 S2 逐字节相同。`relocs=0 copies=0 plts=0` 时 `wm_body_load_time` 一条指令都不发，wrapper body 与 S2 相同 |
| D2 四例全绿 | `sh out/d2-subset.sh` → **32 ok**，四个 `.wasm` 与 S1/S2 逐字节相同（`afc1e0ed2d67a18e`/`b86f3f634558a2ee`/`260d487fbe7fd76f`/`8e54788fa062f0b6`） |
| 单元测试 | `c6c -I src -test`：`lift` 512、`link` 52、`machine` 177、`wasm/encode` 4、`wasm/lower` 4、`wasm/blocks` 13、`wasm/flags` 9、`wasm/alu` 23，全部 0 failure |
| 补丁本身 | 全新 `51efc9f` 副本上 `patch -p1 < d3-s1-libs.patch`、`< d3-s2-modules.patch`、`< d3-s3-relocs.patch` 均干净应用，`sh build.sh` 通过，`src/` 与施工树逐文件相同 |

### 7.3 架构结论：动态程序仍然只产出一个 wasm 模块（S4 因此缩小）

S2 的判断在 S3 用模块本身验证了一遍（把 `fix.wasm` 的段表解出来）：

| 段 | 数量 / 内容 |
|---|---|
| `import` | 3：`linux.syscall`、`env.__x64_bad_addr`、`env.__x64_trap` |
| `function` / `code` | 24 个 body，一个模块里既有 exe 的也有 DSO 的 |
| `memory` / `data` | 1 份内存、11 个 data 段（两个 ELF 各 4 个 PT_LOAD，余下是初始栈与模块级数据） |
| `export` | 3：`memory`、`__w_win_table`、`_start` |
| `elem` / `global` / `type` | 1 / 10 / 10 |

证据不是"数了段"，而是段里的 body 真的执行了：客态 `call dso_answer@plt` 落到的 body 是从
`libdso.so` 的 `.text` 读出来的（返回 42），DSO 的 `.data/.got` 也进了同一份 `memory`。
`PlanFunc.mod` 只决定"从哪个 ELF 读字节、放哪一行镜像"（S2 的 `WImage.mod[]/modbase[]` 与
`WMem.mod_host[]`），不决定产物里出现几个 wasm 模块。

所以 **S4 缩成"把已经带上的启动期元数据说完"**，没有新的元数据要搬：
`__w_win_table` 就是宿主唯一需要的那份 loader 元数据（窗口表 + 各模块镜像行），S3 之后它
已经是"重定位表落地后"的形态。S4 真正剩的只有两件可选的收敛：

1. 多模块现在**必须** `--soft-mmu`（模块 1 在 `MODULE_BASE 0x10000000`，`src/x64/link.c6:65`，
   超出 1:1 形状的 453 页 `W_GUEST_PAGES`）。要么扩窗让 1:1 也能多模块，要么把这条约束
   固化成文档事实——本阶段维持后者（具名拒绝仍在，见 §6 那一行）。
2. 代价：每行约 15 B（实测 `fix.wasm` 的 wrapper body 56 B，含 3 行 + `call` + 尾部 trap），
   1,540 行约 23 KB；对 43 MB 的静态产物是 0 字节（`relocs=0`）。S5 若嫌大再 outline 成
   线性表 + 一次循环，现在不值得。

### 7.4 S4 起手点（实测到的具体缺口）

- **唯一的硬阻断是 D4 的指令面**：发射是全程序的，`atan2l`/`asinl`/`atanl`/`expm1l` 这类
  long double 数学函数虽然 `_start` 走不到，仍会被发射，于是 13 个 x87 + 5 个 xadd 函数
  顶着发射不放行。两条路：(a) D4 把 x87/xadd 补齐；(b) 发射前按可达性剪枝（S2/S3 的
  `reached=1813` 已经有这份数据），后者是"能起但不是完整程序"的取舍，必须在文档里说清楚，
  不能静默。
- **IFUNC / 运行期蹦床仍是具名拒绝**（`kind=1`/`kind=2` 与 IRELATIVE 行）：这两个 musl
  程序没有触到，alpine 的 glibc 程序会用；S4/S5 再决定是补 `@x64_apply_ifuncs` 的等价物
  还是继续拒绝。
- **两套近似要收成一套**：libc 那 1779 个"可达"函数仍靠 `wm_mark_data_ptrs` 的 RELATIVE
  平移（`shift = modbase − image_base`）拿到（S2 遗留）。真表已经落地，这段应改为问
  `lf_plan_load_time` 的同一张表，否则两套近似会互相掩盖；这一条不影响"能起"，属于正确性
  收尾。

## 8. S4 实测（`tools/x64lang/patches/d3-s4-xadd.patch`，基线 `51efc9f` + S1 + S2 + S3）

以下全部是对 lifter `main` `51efc9f` 干净副本按 S1 → S2 → S3 → S4 顺序 `patch -p1`、
`sh build.sh` 通过之后的实测输出（`PATH=/usr/bin:/bin`，clang 在 `/usr/lib/llvm-19/bin`，
该 PATH 够不到它；xadd fixture 由宿主 gcc 编出，被举证的发射/运行路径全程零 clang）。

### 8.1 做了什么（一处实现位置修正 + `xadd` 真模型）

- **实现落在真正的发射路径上**：§1 的 S4 条目写的是 `src/x64/wasm/alu.c6`，实测该文件只被
  `tests/alu_emit.c6`（`tests/alu.sh` 的对拍单元）引用，产线
  `module.c6 → lower.c6/blocks.c6` **不 import 它**；拒绝行
  `… xadd unsupported by the direct backend` 由 `src/x64/wasm/lower.c6` 的
  `wl_unsupported` 产生。所以 `xadd` 实现在 `lower.c6`，`alu.c6` 一行没动——在它里面加
  实现只会是产线走不到的死代码。
- **改动（1 文件，+105/−0 行）**：`WM_XADD = 78` 进 `enum WMnem`（镜像
  `x64.decode.M_XADD`：解码侧本来就把 `0f c0`/`0f c1`（含 `0x66`/REX.W）解成
  dst = r/m、src = GPR、同宽）；`WD_XADD` 进 `enum WDKind`；`WD_ROWS` 加一行
  `{WM_XADD, WD_XADD, 0, 0, 0}`，于是 `wd_find` 不再掉进 `wl_unsupported`（不告警、
  不跳过、不回落 IR）；`wl_insn` 加一个 `case`；发射体是紧跟 `wl_xchg` 的 `wl_xadd`。
- **语义**：`TEMP = DEST + SRC; SRC = DEST; DEST = TEMP`。flags 与 `add` 完全同源：a/b/r
  落 `WL_FA/WL_FB/WL_FR`、`WL_FK = FK_ADD | 宽度<<8`、`WL_FCF = 0`，正是 `wl_alu` 给普通
  `add` 留下的那份惰性状态，因此 CF/OF/ZF/SF/PF 由同一个 flag helper 算，不存在第二份
  可以漂移的公式。
- **宽度 1/2/4/8 全走**（`0f c0`、`0f c1`、`66 0f c1`、`48 0f c1`），内存/寄存器目的操作数
  都走，`AH..BH` 源也走；写入宽度的合并/清零策略原样沿用 `wl_put_gpr`。
- **两处写顺序（都可被观测）**：寄存器目的先写 SRC（旧 DEST）再写 DEST（和），
  `xadd %rax,%rax` 因此得 `2*rax`；内存目的先存和、后写 SRC——因为 `wl_put_gpr` 的
  1/2 字节合并路径借用 `WL_TMP`，而 `--soft-mmu` 解析后的宿主地址正躺在那儿，存储必须先
  消费它（该顺序对结果不可观测：有效地址早已解析完）。
- **`lock` 政策照抄其它 RMW**：`f0` 前缀由解码器接受（`x64.decode.lock_lowered` 列了
  `M_XADD`），本后端不建模原子性，理由与 `lock add`/`lock or`/`lock xchg` 一字不差
  （单 guest CPU，load/add/store 本身就是整个事务）；`lock` 落在**寄存器目的**上仍是
  解码期的 #UD 拒绝。这一条不是可选的：这对程序里的每个真实站点都是 `lock xadd`
  （首个是 `0x11068280 [f0 0f c1 05 38 cc 03 00]`），不接受它 xadd 的拒绝数不可能归零。

### 8.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **动态对 xadd 拒绝归零** | `/tmp/dynroot/bin/busybox --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 --soft-mmu --survey`：`refused=18` → **`refused=13`**，`survey refusal xadd=5` **整行消失**，`survey refusal x87=13` 不动（module 0 仍 `refused=0`，module 1 `18 → 13`）。行数变化只有这一类解释得通：`blocks 19814 → 19980`、`structured 1590 → 1593`、`dispatcher 308 → 310`、`instructions 79822 → 80257`、`syscalls 469 → 503`，即原来被拒绝的 5 个 body 现在正常发射了 |
| 新的 refusal_first 就是 xadd 之后的下一个缺口 | 改后 `survey refusal_first 0x0000000011054a7a [d9 fa] x87 unsupported by the direct backend`（libc `sqrtl` 的 `fsqrt`）；改前是 `0x0000000011068280 [f0 0f c1 05 38 cc 03 00] xadd …` |
| **fixture：真机 vs 直出逐字节** | 10 个 `xadd` 用例 + 2 个 `add` 对照（`xaddq-m64`、`xaddb-m8`、`xaddw-m16`、`xaddl-m32`、`xaddq-rr`、`xaddq-cf`、`xaddq-zf`、`xaddq-self`、`lock-xaddq`、`xaddb-ah`、`addq-cf`、`addq-of`），stdout 连头行与 `sig` 行共 14 行：native、1:1 直出（68,640 B wasm）、`--soft-mmu` 直出（73,067 B）三次 stdout **逐字节相同**（`sha256 0280a4e995cef927…`），exit code 均 87，`sig=0xc3211669f768a257`、`selfcheck=ok`。每行都是 `dst/src/old/new/f=` 四个值加一个 flags word（`cf|of<<1|zf<<2|sf<<3|pf<<4`）：`old` 是被 xadd 换回源寄存器的旧目的（`xaddb` 的 `old=0xdeadbe9a` 还证明 1 字节写只并进低 8 位），`xaddq-self` 的 `new=0x200000002` 证明 DEST 最后写，`lock-xaddq` 覆盖 musl 实际用的锁定形 |
| **改前同一 fixture 是硬错误** | S3 树（无本补丁）：`x64lang: /tmp/xadd-fix/xadd: 0x000000000040138a [4c 0f c1 03] xadd unsupported by the direct backend`，exit 1，无产物。fixture 实际覆盖的编码：`4c 0f c1 03`、`44 0f c0 45 00`、`66 45 0f c1 01`、`45 0f c1 01`、`4d 0f c1 c1`、`48 0f c1 c0`、`f0 4c 0f c1 03`、`0f c0 22` |
| **flags 与 add 同源（fixture 自证）** | 两个对照行把同样的操作数走一遍 `add`：`addq-cf … xaddf=0x1 addf=0x1 same=1`、`addq-of … xaddf=0x1a addf=0x1a same=1`；不等即 fixture 以 99 退出 |
| 单模块逐字节不变 | 静态 `/tmp/bb/busybox --argv busybox,--list --soft-mmu`：sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`、43,040,452 B、`unsupported_insns=0`、`windows=7`，与 S1–S3 逐字节相同。`--stats` 只有一处必然变化：`coverage=82 → 83 opcodes`（多了一行 dispatch） |
| D2 四例全绿 | `sh out/d2-subset.sh` → **32 ok**，四个 `.wasm` 与 S3 逐字节相同（`afc1e0ed2d67a18e`/`b86f3f634558a2ee`/`260d487fbe7fd76f`/`8e54788fa062f0b6`）——新行不影响不含 xadd 的程序 |
| S3 fixture 不动 | `fixmain --lib libdso.so --soft-mmu` → `modules=2 relocs=3 copies=0 plts=1`，宿主 exit 7、stdout `42\n` |
| 单元测试 | `c6c -I src -test`：`wasm/module` 186、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`lift` 512，全部 0 failure |
| 补丁本身 | 全新 `51efc9f` 副本上 `patch -p1` 依次应用 S1、S2、S3、S4 均干净（S4：1 文件 +105 行），`sh build.sh` 通过（21,942,362 B / 63,601 符号），`src/` 与施工树 `diff -r` 完全相同；用这份新构建重跑 survey 与 fixture，结论与上表逐字一致 |

### 8.3 剩下的指令面（S4 之后）

- **x87 仍是 13 个 body，且比 §S4 记的更宽**：§S4 的括注说"`fsqrt`/`fscale` 已支持"，
  实测不是——解码把整个 `d9 f0..ff` 归成 `X87_TRANS_REG`（`src/x64/decode.c6:970`），
  直接后端的 x87 模型对它整体按名拒绝，`fsqrt` 与 `fscale` 都在里面。libc 里共 17 个
  long-double 数学 body 带这一组（`acosl`/`asinl`/`atan2l`/`atanl`/`exp2l`/`expl`/
  `expm1l`/`floorl`/`fmodl`/`log10l`/`log1pl`/`log2l`/`logl`/`remainderl`/`remquol`/
  `rintl`/`sqrtl`），其中 13 个进了 plan 并被拒绝（`survey refusal x87=13`，与 S2/S3 一字
  不差）。所以 S4 的这个子项应当按"整组 `d9 f0..ff` + 80-bit 正确舍入"来做，而不是只做
  §S4 列的 `f2xm1`/`fyl2x`/`fyl2xp1`/`fpatan` 四条。
- **发射仍停在同一处**：`busybox --lib libc --soft-mmu -o dyn.wasm` 现在报
  `0x00000000110541e7 [d9 f3] x87 unsupported by the direct backend`（`atan2l` 的
  `fpatan`），与 S3 相同——S4 把 xadd 这一类清掉后，唯一的硬阻断就是这 13 个 x87 body，
  它们正是 §7.4 说的"整程序发射"代价。
- **`lock` 语义的边界写在这里**：`lock xadd`/`lock add`/`lock cmpxchg` 等一律按非原子
  的 RMW 发射（单 guest CPU 语义等价）。将来直出要跑多线程 guest 时，这一批 lowering
  必须一起换成原子序列，不能只改 xadd。

## 10. D5 step 0 实测（`tools/x64lang/patches/d5-s0-data-carve.patch`，基线 `51efc9f` + S1 + S2 + S3）

编号照 §2.2 的优化清单：本节就是那份清单的**第 0 项**——"data 段不重发 `.text`"。
（§9 留给 S5，本节先落 D5 的第一笔。）以下全部是对 `51efc9f` 干净副本按 S1 → S2 → S3 →
S4 之后接本补丁、`sh build.sh` 通过之后的实测。

### 10.1 问题锚点：每条指令字节发货两次

`wm_data_image`（`src/x64/wasm/module.c6`）过去把每个 `PT_LOAD` 的整段 `p_filesz` 发一遍。
静态 busybox 的段表是

| PT_LOAD | vaddr | filesz | 内容 |
|---|---|---:|---|
| 0 | `0x400000` | 616 | ELF 头 + 程序头（`AT_PHDR` 要它） |
| 1 | `0x401000` | **897,342** | `.init` `.text` `.fini`（R E） |
| 2 | `0x4dd000` | 235,112 | `.rodata` `.eh_frame` |
| 3 | `0x517f00` | 1,405 | `.ctors` `.data` `.got` |

第 1 段就是本次发射已经覆盖的指令字节：**代码已经按指令 lowering 发了一遍，文件字节又当
数据发了一遍**。所以 data 段 1,135,242 B ≈ 整个 ELF（1,145,088 B），而 IR 链只发
650,209 B 且不含 `.text`。

### 10.2 规则：只丢"可达指令覆盖"的字节

`--stats` 每模块一张逐字节 bitmap（覆盖 `[base, base + image_size)`，静态 busybox 是
1,171,456 B → 146,432 B 位图），一个字节被标记当且仅当**两条同时成立**：

1. 本次发射成功的一个 body 里的一条已解码指令覆盖它（`insn.addr .. +len`）；
2. 那条指令属于该函数 CFG 从入口**可达**的基本块（`wm_cover_body` 走的是
   `x64.wasm.blocks::wb_rpo` 用的同一组后继边，所以"可达"两处同义）。

第 2 条是保住 `.text` 里数据的关键：switch 表永远跟在读它的那条间接跳转后面，而间接跳转
的编译期后继是未知的，于是表字节被解码成"入口到不了的指令"，**不进丢弃集**，guest 的
`movslq table(,%rax,4)` 仍从镜像里读到它。对齐填充、函数尾部到不了的多余解码、`.rodata`、
`.eh_frame`、`.data`、`.bss` 也都不满足条件（没有任何可达指令覆盖它们）。可疑的字节一律留下。

发射侧是补集：逐段扫 `p_filesz`，把未覆盖的字节切成若干 active 段。短于 `W_DATA_MIN_GAP`
（12 B）的洞被**吸收**进相邻段而不是切出去——多一个段头要 1 字节 flags + `i32.const 偏移`
（2..6）+ 1 字节 end + 长度 uleb（1..3）≈ 10 B，洞比它小就不值得切。被吸收的字节按原值重
发（无副作用：模块自己的代码从不取指），没发的字节保持线性内存的初值 0。

时间/空间代价：每函数一次 `calloc` 级的位图走查（随 `wb_analyse` 已有开销），整程序一次
位图分配，静态 busybox 的 data 段被切成 264 段。

### 10.3 数字（`tools/x64lang/wasm-size-report.mjs`，zlib level 9）

| 静态 busybox `--argv busybox,--list --soft-mmu` | 改前 | 改后 | Δ |
|---|---:|---:|---:|
| raw | 43,040,452 | **42,202,113** | **−838,339（−1.95%）** |
| code | 41,893,222 | 41,893,222 | 0（发射器没动） |
| data | 1,135,242 | **296,903** | **−838,339（−73.8%）** |
| elem | 7,717 | 7,717 | 0 |
| **gz** | **3,504,901** | **2,953,936** | **−550,965（−15.7%）** |
| B/指令 | 157.44 | 154.37 | −3.07 |
| gz/指令 | 12.82 | 10.81 | −2.01 |
| data 段自身 gz | 713,647 | 162,951 | −550,696 |

对账（新的 `--stats` 行，`data_bytes= dropped_code_bytes= data_segments=`）：

- `dropped_code_bytes=840248`、`data_bytes=294227`，两者和 **1,134,475** = 上表四个
  `PT_LOAD` 的 `filesz` 之和，一个字节不差。
- `840,248 / 897,296`（`.text`）= **93.64%**；按第 1 段（897,342 B）算是 93.63%。
- 第 1 段里留下的 `897,342 − 840,248 = 57,094 B` 是不可达解码尾巴 + 对齐填充 + 被吸收的
  短洞；非可执行三段 `616 + 235,112 + 1,405 = 237,133 B` 全留，合计 294,227 B
  （`237,133 + 57,094`，与 `data_bytes` 对上）。
- `data_segments=264`：段头约 10 B/段，264 段即约 2.6 KB 固定开销，已含在 −838,339 里。
- 1:1 形状同样受益：`39,748,413 → 38,910,334 B`（−838,079），同一批计数器
  （`dropped=840,248`）——说明 carve 与地址翻译形态无关。

gz 结论（§10.5 的诚实判断）：被丢掉的 840,248 B 是 x86 指令字节，不是零填充（data 段里零
只占 11.4%），按 65.6% 的比率压出 550,965 B 的 gz 收益，**比 §2.2 预估的 −0.4 MB 还多 0.15 MB**。

### 10.4 验收

| 验收 | 命令 / 事实 |
|---|---|
| ① 体积五联表 | 上表：raw 43,040,452 → 42,202,113、code 不变、data 1,135,242 → 296,903、gz 3,504,901 → 2,953,936、elem 不变；新产物 sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`（旧产物 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`，重合说明基线可复现）；`dropped_code_bytes=840248` 对 `.text` 897,296 B |
| ② 全 applet 逐字节（**门禁**） | `node tools/parity/all-applets.mjs --backend direct --guest … --jobs 8`：`applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`，66.3 s。语料用的是 `busybox:1.36.1-uclibc` 的 busybox，两侧都用本轮 x64lang 重出：**改后 guest 42,278,569 B / `4869aaa1…`，改前（S3 树）guest 43,118,115 B / `0bd2763a…`——后者与上一轮 405/405 的 stamp 逐字节相同**，所以这次对比的确实是"同一个程序的改前 vs 改后"，不是陈旧产物 |
| ③ 无补丁依赖的 spot check | `--list`：旧产物 404 行 vs 新产物 404 行 `diff` 空，两者又与 native alpine busybox 的 `--list`（404 行）逐字节相同。`df -h`：两个 guest 走 harness 自己的 `--wasm-case` 通道，stdout 均 67 B（`Filesystem … Mounted on` 一行），`cmp` 相同、exit 0 |
| ④ D2 子集 + S3 fixture | `bash out/d2-subset.sh /tmp/d5s0/build/x64lang` → **32 ok / PASS**（IR 参考腿需要 clang，所以这条在带 `clang` 的 PATH 下跑）。S3 fixture `fixmain --lib libdso.so --soft-mmu` → `modules=2 relocs=3 copies=0 plts=1`、6,577 B（S3 记录是 6,655 B；data 段 2,829 → 2,751 B：70 B 代码不再重发，段头/切段把差额补回来一部分）、宿主 exit 7、stdout `42\n` |
| ⑤ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` S1/S2/S3/d5-s0 干净（2 文件、+341/−2），`diff -r src` 与施工树完全相同，`sh build.sh` 通过（21,935,953 B / 63,596 符号），用它重出静态 busybox 产物 sha 与施工树一致（`fb2f5fa3…`） |
| 单元测试 | `c6c -I src -test`：`wasm/module` 186、`wasm/blocks` 13、`wasm/lower` 4、`wasm/encode` 4，全部 0 failure（与 S3/S4 的计数相同） |
| `--stats` 新行 | `x64lang: stats data_bytes=294227 dropped_code_bytes=840248 data_segments=264`，单独一行：上面那条 `backend=direct …` 是冻结契约（`tests/run.sh:5224` 的 `d2_stats_re` 锚了 `$`），没有增删字段 |

### 10.5 结论与起手点

- **gz 真的降了 0.55 MB**（预测 0.4 MB）：被丢的是可执行段的原始机器码，压缩率 65.6%。
  这一项之后 gz 的构成变成 code 2,781,796（94.2%）+ data 162,951（5.5%）+ 其余 ~9 KB——
  **data 侧已经没有肉了，D5 剩下的 2.95 MB 全在 code 侧**，这也是 §2.2 第 1 项（guest 状态
  进 wasm globals）该被当成下一个主线的原因。
- **step 1 直接建在这套度量上**：`--stats` 再加一行 `spill_bytes=`/`globals=`（同样不碰冻结
  行），KPI 仍是 `wasm-size-report` 的 gz + 405/405 门禁。要注意的耦合：call 边界 spill 的
  消除必须照顾 `__w_resume` 的**函数内部重入**（`WEntry`/`wn_resume` 那一套）——被内部重入
  的 body 只有在入口块才能假设"状态块 = 活值"，这正是 §2.2 第 3 项要按 guest 函数重划边界的
  地方。
- **carve 的三条边界**（都不影响正确性，但是下一步的体积空间）：
  1. `.eh_frame` 34,080 B 仍然照发。它不是代码，规则不碰它；只有"guest 真的 unwedge 到
     `.eh_frame`"时才需要它，可按段名单独丢（下一笔约 −34 KB raw）。
  2. 可执行段里还剩 57,094 B（不可达尾巴 + 对齐填充 + 被吸收的短洞）。把短洞阈值降到 ~4 B
     或改用 passive 段 + `memory.init` 还能再挤出几十 KB，代价是段表变长。
  3. 本项的正确性前提写死在这里：**guest 从不读自己的代码字节**。运行期唯一读可执行段的是
     上面说的表；直出的 trap 诊断只打 `where`/`reason`（`adapter.mjs::_directDiagnostic`），
     不回读指令字节。证据是 405/405 + D2 32 ok + S3 fixture；若将来有程序做自校验
     （`/proc/self/exe` 之外的 self-CRC、运行时改写 `.text`），要先把对应段加回白名单。
- **与 carve 无关的既有缺口**：1:1 形状跑静态 busybox 仍报
  `bad guest address 0x00000000fffffff8 width 4`（`%fs` 未落地），**改前改后同一条消息、同一个
  地址**，本项没有让它变好也没有让它变坏。
