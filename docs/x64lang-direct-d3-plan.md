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
| 窗口表 | 可复用：`W_WIN_MAX_ROWS=70` = 64 模块 + 5 进程行 + 1 scratch（`module.c6`，与 `lower.c6` 的 `WX_MAX_ROWS` 同公式、运行时对表；S6b 之前是 16 行/≤16 MiB 每模块），动态程序只需要 7 行 |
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
  `--survey`，全部 refusal 只有两类）：`xadd` 5 处；x87 13 处（`survey refusal x87=13`
  只有一个桶，看不出具体指令，所以这一项要靠 §8.4 的逐站点审计）。
  **两处订正（S4 实测）**：
  1. 本节早先说"`fsqrt`/`fscale` 已支持"是错的——解码把整个 `d9 f0..ff` 归成
     `X87_TRANS_REG`（`src/x64/decode.c6:970`），直接后端对它整体按名拒绝，`fsqrt`/
     `fscale` 都在里面；libc 里该组共 17 个 long-double body（§8.4 的交叉核对：24 个
     站点里 17 个落在 plan 的 body 内、7 个今天不被解码）。
  2. 本节早先写"13 处 = `f2xm1` 4 + `fyl2x` 4 + `fpatan` 4 + `fyl2xp1` 1"是**整个 libc
     的按助记符站点总数**，不是被拒绝的 13 条。逐站点实测（`tools/x64lang/x87-group-audit.mjs`
     的 `totals`，`--verify` 13 条自检）给出：全 libc **24 个站点 / 17 个 body**，其中
     **11 个可精确计算、13 个是超越函数**（`f2xm1` 4、`fyl2x` 4、`fpatan` 4、`fyl2xp1` 1）。
     拒绝是按 **block** 记的（一个 block 只报一条），所以这 13 条拒绝不能直接按站点
     mnemonic 摊开——§8.4 的"13→7→3→1→0"是**按当前解码顺序的预测**，S4a′ 落地后要用
     实测替换它，不能当成结论。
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
  - **CI 门禁（套件 id `x87-golden`，`.github/workflows/tests.yml` 经 `tools/ci/run-node-suites.mjs` 必跑）**：`tools/x64lang/check-x87-golden.mjs` 要求 `gen --n 200` 逐字节复现本向量文件（日志给出 sha256）、文件形状与 4 条溢出/8 条 -0 策略行、selftest 计数 ≥72、正反两向 `check`（1 ULP 改动必须 `mismatches=1`+`ulp 1`+退出 1），并用套件内自带的 BigInt exp/ln/atan 参考独立复算 6 行与全 800 行——手改向量、参考漂移、比较退化成浮点比较都会红。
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
| 与 S4/D5 的叠放顺序（监控方独立复核） | S1 → S2 → S3 → **S4(xadd)** → S4a 全部 `patch -p1` 干净（只有 offset），`sh build.sh` 通过；再叠 `d5-s0-data-carve.patch`（`--dry-run` 干净 → 实贴 → 重建）后静态 busybox 仍是 **42,202,113 B / sha256 `fb2f5fa3…`**，与只有 D5 时的产物**逐字节相同**——S4a 与 xadd、D5 三者互不影响 |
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

### 8.4 `d9 f0..ff` 的实测用量（镜像自带 libc）

S4a′/S4b/S4c/S4d 的先后顺序要按镜像里的真实用量排，不能按 §S4 举的那一条例子。本节把整组
在镜像自带 libc 里数清楚，并给出每条指令要满足的最小语义。

- **为什么必须专门数**：后端按名拒绝的是整组（`src/x64/decode.c6:970` 把 `d9 f0..ff` 整段
  归成 `X87_TRANS_REG`），而拒绝行只写 `x87`：
  `0x0000000011054a7a [d9 fa] x87 unsupported by the direct backend`。survey 的直方图因此
  只有一个桶 `survey refusal x87=13`，看不出这 13 个 body 里到底是 `fsqrt` 还是 `fpatan`。
- **工具**：`tools/x64lang/x87-group-audit.mjs`（纯 Node + 宿主 `objdump`，**不需要 lifter
  构建**，无 npm、无网络）：
  `node tools/x64lang/x87-group-audit.mjs <elf> [--json out.json] [--md out.md] [--verify]`。
  - 按 **opcode 字节**识别（剥掉前缀后 `d9 f0`…`d9 ff`），助记符来自脚本内置的 16 项表，
    再与 objdump 的文本逐条对拍；不一致会打印出来而不是静默（本次 24/24 一致）。
  - body 名来自符号表：有 `.symtab` 用 `.symtab`，没有就用 `.dynsym`（镜像这个 libc 是
    strip 的，脚本打印 `names-from=.dynsym`）；body 尾按"下一个函数符号"界定，与 lifter 对
    `size=0` 符号的规则同源（`lf_next_func_vaddr`）。
  - 站点字节再从**文件**按节头算出的偏移读回来逐字节比对（不信任 objdump 的列表），并对可
    执行节做一次 `d9 f0..ff` 原始字节扫描，把"不是指令起点"的字节也数出来。
  - `--verify` 跑 13 条自检（本次全过）；同一输入两次运行，JSON 与 Markdown 逐字节相同。
- **输入**：`/tmp/dynroot/lib/libc.musl-x86_64.so.1`（ET_DYN，662,120 B，sha256
  `6600020a…cb067552`，`.text` vaddr `0x14080` / 文件偏移 `0x14080` / `0x56d7b`）。
  `/tmp/dyn/busybox`（sha256 `6dcd5f01…2fde1302`）在这一组里 **0 个站点**：原始
  字节扫描有 81 处 `d9 f0..ff` 字节对，没有一处是指令起点。所以 13 条拒绝全部来自 libc。
- **实测总量：24 个站点、17 个 body、9 个助记符出现、7 个从不出现。**

| 助记符 | opcode | 站点 | body | 算什么 | 精确可算 |
|---|---|---:|---:|---|:--:|
| `f2xm1` | `d9 f0` | 4 | 3（`expm1l` `exp2l` `expl`） | 2^x−1，\|x\|≤1 | 否 |
| `fyl2x` | `d9 f1` | 4 | 4（`log10l` `log1pl` `log2l` `logl`） | ST(1)·log2(ST(0)) | 否 |
| `fptan` | `d9 f2` | **0** | 0 | tan(ST(0))，再压一个 1.0 | 否 |
| `fpatan` | `d9 f3` | 4 | 4（`acosl` `asinl` `atan2l` `atanl`） | atan2(ST(1), ST(0)) | 否 |
| `fxtract` | `d9 f4` | **0** | 0 | 尾数与阶码拆成两个值 | 是 |
| `fprem1` | `d9 f5` | 2 | 2（`remainderl` `remquol`） | IEEE 余数 + C2 | 是 |
| `fdecstp` | `d9 f6` | **0** | 0 | TOP−1 | 是 |
| `fincstp` | `d9 f7` | **0** | 0 | TOP+1 | 是 |
| `fprem` | `d9 f8` | 1 | 1（`fmodl`） | 截断余数 + C2 | 是 |
| `fyl2xp1` | `d9 f9` | 1 | 1（`log1pl`） | ST(1)·log2(ST(0)+1) | 否 |
| `fsqrt` | `d9 fa` | 3 | 3（`acosl` `asinl` `sqrtl`） | 正确舍入的平方根 | 是 |
| `fsincos` | `d9 fb` | **0** | 0 | sin 与 cos 两个结果 | 否 |
| `frndint` | `d9 fc` | 3 | 3（`exp2l` `floorl` `rintl`） | 按 RC 舍入到整数 | 是 |
| `fscale` | `d9 fd` | 2 | 2（`exp2l` `expl`） | ST(0)·2^trunc(ST(1)) | 是 |
| `fsin` | `d9 fe` | **0** | 0 | sin(ST(0)) | 否 |
| `fcos` | `d9 ff` | **0** | 0 | cos(ST(0)) | 否 |

- **从不出现的 7 条**：`fptan`、`fxtract`、`fdecstp`、`fincstp`、`fsincos`、`fsin`、`fcos`。
  按 §S4 的政策它们仍要补（表外指令一律硬错误），但**它们的验收不能拿这个镜像当证据**，只能
  靠向量；S4d 的四条还得照 `x87-golden` 的格式新加向量。
- **可精确计算的 11 个站点**：`fsqrt` 3、`frndint` 3、`fscale` 2、`fprem1` 2、`fprem` 1。
  一个都不需要超越函数模型；其中 9 个落在 plan 的 body 里（只有 `acosl`/`asinl` 的 `fsqrt`
  今天不进 plan，见下）。

**逐 body（body 名 = 符号表名；`plan 拒绝` 列是下面黑盒测出来的）**：

| body | 地址 | 站点 | 助记符（站点地址） | plan 拒绝 |
|---|---|---:|---|---:|
| `acosl` | `0x541b5` | 2 | `fsqrt@0x541c3` `fpatan@0x541c9` | 0 |
| `asinl` | `0x541cc` | 2 | `fsqrt@0x541da` `fpatan@0x541dc` | 0 |
| `atan2l` | `0x541df` | 1 | `fpatan@0x541e7` | 1 |
| `atanl` | `0x541ea` | 1 | `fpatan@0x541f0` | 0 |
| `expm1l` | `0x541f3` | 1 | `f2xm1@0x5421c` | 1 |
| `exp2l` | `0x5422b` | 4 | `frndint@0x54280` `f2xm1@0x54286` `fscale@0x5428a` `f2xm1@0x542b2` | **2** |
| `expl` | `0x542c2` | 2 | `fscale@0x542e0` `f2xm1@0x54382` | 1 |
| `floorl` | `0x543ae` | 1 | `frndint@0x543c5` | 1 |
| `fmodl` | `0x5498d` | 1 | `fprem@0x54995` | 1 |
| `log10l` | `0x549bb` | 1 | `fyl2x@0x549c1` | 0 |
| `log1pl` | `0x549c4` | 2 | `fyl2xp1@0x549da` `fyl2x@0x549e1` | 1 |
| `log2l` | `0x549e4` | 1 | `fyl2x@0x549ea` | 0 |
| `logl` | `0x549ed` | 1 | `fyl2x@0x549f3` | 1 |
| `remainderl` | `0x54a10` | 1 | `fprem1@0x54a18` | 1 |
| `remquol` | `0x54a24` | 1 | `fprem1@0x54a2c` | 1 |
| `rintl` | `0x54a65` | 1 | `frndint@0x54a69` | 1 |
| `sqrtl` | `0x54a76` | 1 | `fsqrt@0x54a7a` | 1 |

**与 emit plan 的交叉核对（13 条拒绝落在哪些站点上）**

- **计数单位是函数，不是指令**：`module.c6:2005`/`2032` 在 `wm_try_decode`/`wm_try_emit_fn`
  失败时各 `nfn_refused++` 一次，一个 body 只记一条，记的是它**第一条**被拒的指令。所以
  `refused=13` 是 13 个计划内的函数。
- **三个可直接测的锚点，别混用**：`first_refusal=0x00000000110541df` 是 `atan2l` 的
  **函数起点**；打印出来的 `survey refusal_first 0x0000000011054a7a [d9 fa]` 是 `sqrtl` 的
  `fsqrt`——那条打印用的是 `refuse_msg`，每拒绝一个函数就被覆盖，只有 `refuse_first` 是
  "只记第一次"，所以它其实是**最后**一条拒绝；emit 模式停在
  `0x00000000110541e7 [d9 f3]` = `atan2l` 的 `fpatan`，与 `first_refusal` 一致。
- **测法（纯黑盒，不读 lifter 状态）**：把 libc 拷到 `/tmp`，按本节的 JSON 把 24 个站点的
  2 字节换成 `87 c0`（`xchg %eax,%eax`，等长、不改 flags、不碰 x87 栈），每次只把一个 body
  的那一组换回原字节，跑 pair 的 `--survey`：
  - 11 个 body（`atan2l` `expm1l` `expl` `floorl` `fmodl` `log1pl` `logl` `remainderl`
    `remquol` `rintl` `sqrtl`）各得 `survey refusal x87=1`——在 plan 里，被拒。
  - `exp2l` 一次换回它全部 4 个站点得 **2**（单独换回任意一个也是 2，且
    `first_refusal` 都是 `0x5422b`）：该区域在 plan 里由**两个**函数覆盖，所以一条 body
    记两条拒绝。
  - 5 个 body（`acosl` `asinl` `atanl` `log10l` `log2l`）恒为 **0**——不在 plan 里。
- **基线校验**：24 个站点全换成 `87 c0` 后 `refused=0`（`blocks 19980 → 20029`、
  `instructions 80257 → 80416`），说明这 13 条拒绝确实只来自这一组，没有第二个来源。
- **第二条独立验证**：把 `d9 d0`（`fnop`，解码器按名拒绝：`unsupported x87 register form`）
  种到站点位置上。种在被解码的 12 个 body 里，运行立刻失败并点名，例如
  `zero-sized exp2l at 0x000000000005422b in .text does not decode at 0x0000000000054280
  [d9 d0 …]: unsupported x87 register form`；种在 `acosl` 的 `0x541c3` 上，survey 照常跑完、
  `refused=0`——lifter 根本没走到那段字节。
- **不在 plan 里的 5 个 body（不是 4 个）**：`acosl`、`asinl`、`atanl`、`log10l`、`log2l`，
  共 7 个站点。它们与"符号 `size=0` **且** 镜像里没有任何 `call`/`jmp` 指向"完全重合：这 5
  个 size 全是 0、反汇编里 `call`/`jmp <name>` 计数全为 0；反过来 `size=0` 但有调用者的
  （`atan2l` 1+1、`expm1l` 6、`exp2l` 2、`expl` 7、`floorl` 10、`log1pl` 3+1、`logl` 11+1）
  与 `size≠0` 的（`fmodl` 20、`remainderl` 20、`remquol` 65、`rintl` 7、`sqrtl` 7）全在 plan
  里，17/17 对得上。**这是实测相关性，不是读代码读出的因果**：这 5 个里任何一个只要多出一个
  调用者，它就会进 plan 并开始拒绝，所以 S4a′ 的验收不能只盯今天这 13 条。
- **合计**：24 个站点里 **17 个**落在 plan 的 body 内、**7 个**今天不被解码；13 条拒绝覆盖
  **12 个不同的指令站点**（`0x54280` 被记两次）：`0x541e7` `0x5421c` `0x54280`×2
  `0x542e0` `0x543c5` `0x54995` `0x549da` `0x549f3` `0x54a18` `0x54a2c` `0x54a69` `0x54a7a`。

**每条指令的最小正确语义（子任务的合约）**

| 助记符 | 最小正确语义 | 需要什么 |
|---|---|---|
| `fsqrt` | ST(0) 的平方根，按 64-bit 尾数 RNE 正确舍入；x<0 → #IA，±0/±∞ 原样 | 80-bit 尾数的整数开方，不需要超越函数 |
| `fscale` | ST(0)·2^trunc(ST(1))，**精确无舍入**；\|ST(1)\|≥2^15 或结果越界时 C2=1、结果不变 | 阶码加减 + 溢出/下溢判定 |
| `fprem` | ST(0) − ST(1)·Q，Q = trunc(ST(0)/ST(1))；C2=0 表示一次做完 | 有理数整除，余数精确 |
| `fprem1` | 同上但 Q 取**最近偶数**；C0/C3 = Q 的低 2 位 | 同上 + 偶数取整 |
| `frndint` | 按 CW.RC（最近偶 / ↓ / ↑ / 截断）舍成整数，保留 ±0 的符号 | 纯整数比较移位，无舍入误差 |
| `fxtract` | ST(0) 换成尾数 s∈[1,2)，阶码（整数）压栈；±0 → −∞ 与 ±0 | 位域拆分，逐位精确 |
| `fdecstp` / `fincstp` | `TOP = (TOP ∓ 1) & 7`；不动 tag 与寄存器内容，不设 C1 | 状态机 |
| `f2xm1` | 2^x−1，\|x\|≤1，按 64-bit 尾数 RNE 正确舍入；越界 → #IA | S4a 的 80-bit 核 + exp2 内核 |
| `fyl2x` | ST(1)·log2(ST(0))，只舍入一次；x<0 → #IA，x=0 且 y>0 → −∞ | log2 内核 |
| `fyl2xp1` | ST(1)·log2(ST(0)+1)，\|x\| < 1−√2/2；0 附近不得相消 | log1p 内核 |
| `fpatan` | atan2(ST(1), ST(0))，四象限与两条轴；ST(0) 的符号决定 ±π/2 | atan 内核 + 象限表 |
| `fsin` / `fcos` / `fsincos` | 三角，参数规约按 SDM 的 66-bit π 精确做：\|x\| < 2^63，超出 → C2=1、结果不变；`fsincos` 两个结果共用一次规约 | 三角内核 + 规约表 |
| `fptan` | tan(ST(0))（同一规约），成功时压入 1.0 | 同上 |

- "精确"的口径沿用 §S4：目标是**按 64-bit 尾数正确舍入**，不是与硬件逐位相同（真硬件只保证
  约 1 ULP）；`tools/x64lang/x87-golden.json` 里已就绪的 `f2xm1`/`fyl2x`/`fyl2xp1`/`fpatan`
  就是标准，S4d 的四条要按同样格式补向量。

**这些数字对子任务顺序的含义**

| 步骤 | 新增覆盖 | 本镜像清掉的拒绝 | 之后 `refused` |
|---|---|---:|---:|
| 现在 | — | — | 13 |
| S4a′ | `frndint` `fscale` `fprem` `fprem1` `fsqrt` | 6（`floorl` `fmodl` `remainderl` `remquol` `rintl` `sqrtl`） | 7 |
| S4a 的 `f2xm1` 半 | `f2xm1` | 4（`expm1l` `exp2l`×2 `expl`） | 3 |
| S4b | `fyl2x` `fyl2xp1` | 2（`log1pl` `logl`） | 1 |
| S4c | `fpatan` | 1（`atan2l`） | 0 |
| S4d | `fsin` `fcos` `fsincos` `fptan` | 0（本镜像没有站点） | 0 |

- **本镜像要 `refused=0`，S4d 不是必需的**；但政策要求整组都做（表外指令一律硬错误），它的
  验收只能来自向量，不能拿这个镜像当证据。
- **顺序该改**：§S4 现在写的是 S4a → S4a′。按实测应改成"80-bit 存取/加乘除法核 → S4a′ →
  `f2xm1` → S4b → S4c → S4d"：核是 S4a′ 的前置（`fscale`/`fprem` 的商与积要它），而 S4a′
  一落地就清掉 13 条里的 6 条、且每条都有独立真值可对，`f2xm1` 单独只清 1 条。

## 9. S4a 实测（`tools/x64lang/patches/d3-s4a-f2xm1.patch`，基线 `51efc9f` + S1 + S2 + S3）

（本节占用 §9；§10 的引言原写"§9 留给 S5"，已改为 §11，S5 落地时顺延为 §11。）

以下全部是对 lifter `main` `51efc9f` 干净副本按 S1 → S2 → S3 → S4a 顺序 `patch -p1`、
`sh build.sh` 通过之后的实测输出（`PATH=/usr/bin:/bin`，clang 在 `/usr/lib/llvm-19/bin`，
该 PATH 够不到它；黄金向量 fixture 由宿主 gcc 编出，被举证的发射/运行路径全程零 clang）。
本切片不含 `d3-s4-xadd.patch`（两者改同一文件的不同区域，互不依赖）。

### 9.1 做了什么（80-bit 核心 + `f2xm1` + 拒绝账）

- **参考标准**（§1 已钉死，这里落成可执行的判据）：**80-bit 扩展精度、64-bit 尾数、
  round-to-nearest-even 的正确舍入值**，不是"和硬件逐位相同"。黄金向量由 80 位十进制的
  `bc -l`（`e()`）生成，再用整数算术（Python `Fraction`，**全程零浮点**）正确舍入一次到
  80 位，形成"输入 payload / 期望 payload"两列。
- **扩了哪些 80-bit 核心**（`src/x64/wasm/lower.c6`；本补丁 2 文件 +770/−17 行）：
  double-double 层（`two_sum`/`two_prod`，Dekker `2^27+1` 分裂）→ `xt_tsum`/`xt_tprod`/
  `xt_dadd`/`xt_dmul`；把 64-bit 尾数按 RNE 拆成"53 位主词 + 精确余项"的 `xt_scale`；
  以及把 106 位 dd 收成 `XF_ROUND` 要的 `(hi, lo)` 的那段尾巴（**S4b 直接复用**）。
- **尾巴的口径**：`|rh|·2^(63-ea)` 是整数（`hi` 的高位）；`rl·2^(63-ea)` 量级 ≤ 2^10，
  拆成整数部分 `hib` 与小数 `frac`；`frac·2^64` **是精确整数**（`rl` 只 53 位、量级 ≤ 2^10，
  最低位落在 2^21），所以 128 位的 `(hi, lo)` 一位不丢，缺的只有"`frac` 非零"这一个借位
  标志。同号走 `hi = hia + hib`（带进位规范化），异号走 `hi = hia − hib − [frac≠0]`、
  `lo = −lo` 的**二补数**形——这样 RNE 在"正好半个 ulp"上仍然对（`g=1, r=0, s=0`，
  进位只看 `hi` 的奇偶）；写成"一补数 `~lo`"会让精确值少 2^-64 且让 sticky 恒 1。
- **`f2xm1` 算法**：`u = x·ln2` 用 dd 乘（`x` 先拆成精确的 `(mh, ml)`）；`k = rint(|x|)`
  （0.5 的平局取偶，故 `|x| = 0.5 → k = 0`）；`s = u − k·ln2`（`k = 0` 时 `s = u`）；
  `e = s·P(s)`，`P(s) = Σ_{n=0..24} s^n/(n+1)!` 用 dd 系数 Horner（`|s| ≤ ln2/2`，
  首个被丢项 `s^25/26!` 相对 ≈ 2^-127）；`r = 2^k(1+e) − 1` 由 `2^k` 的精确常数加成
  （`k = 0 → r = e`、`k = 1 → r = 2e + 1`、`k = −1 → r = e/2 − 0.5`），再走一次 64 位
  尾数舍入。
- **小参数路径 `|x| < 2^-80`**（`ef < 16303`）：这里 `f2xm1` 是线性的，而中间结果 `x·ln2`
  会掉进 denormal/0，所以改成"把 `u` 当有效位、把指数补偿进结果指数"（`E = ea + e + 1`），
  一次舍入仍留到最后做。最小 denormal（`2^-16445`）实测回到它自己。
- **特殊值**：`±0 → ±0`（带符号，extended 的连续延拓）；`NaN → payload 置 quiet 位`
  （signaling 置 IE）；`±Inf` 也走 `XF_ROUND`（`−Inf → −1`、`+Inf → 指数上溢`）。
  `|x| > 1` 是 **ISA 的未定义域**（SDM 不给 #IA）：实测硬件把操作数原样返回
  （`2.0 → 2.0`），模型给 `2^x − 1` 的连续延拓（`2.0 → 3.0`、`−2.0 → −0.75`、
  `1.5 → 1.828427…`、`−1.5 → −0.646447…`）——两边都确定、都不报异常；S4a 承诺的范围
  只有 `[−1, 1]`。
- **拒绝账（只减不增）**：`WX87_TRANS_REG` 里 `(aux & 0x0f) == 0`（`d9 f0` = `f2xm1`）
  改成发一个真 helper 调用；其余 `d9 f1..ff`（`fyl2x`/`fyl2xp1`/`fpatan`/`fsqrt`/`fscale`/…）
  **仍是硬错误**——没有 `--allow-*`、没有警告、没有可达性白名单。
- **helper 的发射方式**：`module.c6` 的 `wm_scan_f2xm1` 先做一次 `d9 f0` 字节扫描、再由
  解码器确认，只有真出现 `f2xm1` 才在 `wrapper + 1 + XF_COUNT` 处声明那个 helper
  （`XT_NHELP = 1`）；`wl_xt_helpers` 只发 body、不重新声明（声明顺序由 `w_begin_body`
  硬性要求）。纯字节扫描会误判：实测让静态产物多 5 字节（43,040,457 B / sha `a7243543…`），
  改成"解码器确认"后逐字节不变。
- **两条实现级的坑**（都实测踩到，记给 S4b）：
  1. `xw_selk(m, t, c, k, b)` 的第 5 个参数是**局部变量号**不是常量（`xw_sel`/`selk`/`selk2`/
     `selkk` 四个形状不同）。`xw_selk(…, -1, 1)` 想表达 `±1`，实际发成"`sign ? -1 : local#1`"，
     `k` 变成栈地址 `0x970`，于是所有 `k ≠ 0` 的向量都走错分支，表象只是"末位差 1"，
     不 dump 内部变量看不出来。
  2. `frac·2^64` 是精确整数，sticky 不能按 `t != (f64)trunc(t)` 求（两边是同一个 53 位浮点数，
     永远相等 → sticky 恒 0）；改由 `frac != 0` 直接给借位。

### 9.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **黄金向量 0 失配** | `/tmp/s4a-gold/vectors.txt`：**N = 280**（279 条落在 `[−1,1]`，另 1 条 `x ≈ 1.302` 在域外），**`mismatches = 0`**；其中 98 条 `ef < 16303`（2 条是 ±0 走零路径，其余 96 条走小参数路径）、26 条输入是 denormal。fixture `/tmp/s4a-gold/vec.c`（宿主 gcc，`fldt`/`f2xm1`/`fstpt` 内联汇编，280 条一组）→ 直出 34,980 B wasm，`node tests/direct_host.mjs vec.wasm --expect-exit 0` 退出 0，280 行 16 进制 payload 与 `vectors.txt` 逐字节相同。三条样本（输入 → 期望 = 实测）：`3fff8000000000000000 → 3fff8000000000000000`（`2^1−1`）、`bffe8000000000000000 → bffd95f619980c4336f7`（`2^-0.5−1`）、`00000000000000000001 → 00000000000000000001`（最小 denormal 原样） |
| **真机 vs 正确舍入（口径证据）** | 同一 fixture 跑宿主 x87：280 条里 **12 条与正确舍入不同**，11 条正好 ±1 ulp，第 12 条是域外 `x ≈ 1.302`（硬件原样回显，模型给 `2^x−1`）。这就是"correctly rounded"与"bit-exact with hardware"不能互划等号的一手证据 |
| **`--survey` 的 x87 桶实测 −1（不是 −4）** | 基线（S1+S2+S3）：`refused=18`、`survey refusal x87=13`、`xadd=5`。加 S4a：`refused=17`、**`x87=12`**、`xadd=5`。行数变化：`blocks_model 19814 → 19819`、`structured 1590 → 1591`、`instructions 79822 → 79830`；其余（`plan=1916 reached=1813 emitted=1916 functions=1921 dispatcher=308 cfgs_irreducible=258 cfgs_indirect=39 syscalls=469 lifter_blocks=18113`）一字不动。**−1 而不是 −4 的原因**：拒绝按 **block** 记（一个 block 只报第一处），§1 的订正 2 已经预告过；`f2xm1` 的 4 个站点里只有 1 个是所在 block 的首个拒绝，另 3 个被同 block 的 `fyl2x`/`fpatan` 遮住。§1 里"13→7→3→1→0"的预测外推自此作废，以本表为准 |
| 静态单模块逐字节不变 | `/tmp/bb/busybox --argv busybox,--list --soft-mmu` → 43,040,452 B、sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`，与 S1–S3 逐字节相同（该程序不含 `f2xm1`，helper 一条都不声明） |
| D2 子集 | `bash out/d2-subset.sh /tmp/s4a/build/x64lang` → **32 ok / PASS**（IR 参考腿要 clang，故这条在带 clang 的 PATH 下跑；四次直出本身仍 `PATH=/usr/bin:/bin` 零 clang） |
| S3 fixture 不动 | `fixmain --lib libdso.so --soft-mmu --stats` → `modules=2 relocs=3 copies=0 plts=1`、6,655 B、`coverage=82 opcodes`，宿主 exit 7、stdout `42\n` |
| 补丁本身 | 全新 `51efc9f` 副本 `patch -p1` S1 → S2 → S3 → S4a 全部干净（S4a：2 文件 +770/−17），`sh build.sh` 通过；`src/` 与施工树 `cmp` 完全相同；用这份新构建重跑黄金向量仍 **0 失配**（产物 34,980 B，与施工树逐字节相同），静态产物仍 43,040,452 B / 同 sha |
| 与仓库里已提交的向量文件一致（监控方独立复核） | 不用本切片自带的 `/tmp/s4a-gold/vectors.txt`，改用仓库里 `tools/x64lang/x87-golden.json` 的 **200 条 `f2xm1` 行**重新生成 fixture（`fldt`/`f2xm1`/`fstpt`，200 条一组，`-mstackrealign` 编出）→ 直出 39,162 B wasm，`direct_host.mjs --expect-exit 0 --save-out` 退出 0，**200/200 行与 `out` 逐字节相同**。同一 fixture 跑宿主 x87：**8/200 与正确舍入不同**——两份独立向量集（200 + 280）合计 480 条全部 0 失配 |

### 9.3 剩下的（S4b 的起手点）

- **`fyl2x`/`fyl2xp1`/`fpatan` 仍是硬错误**。按 §8.4 的站点审计（全 libc 24 站点 / 17 body，
  其中 13 个超越函数站点：`f2xm1` 4、`fyl2x` 4、`fpatan` 4、`fyl2xp1` 1），S4a 之后
  这一类还剩 **9 个站点**（`fyl2x` 4 + `fpatan` 4 + `fyl2xp1` 1）。
- **可复用的部分**：dd 层与 9.1 的尾巴（正确舍入）是公共的。`fyl2x = y·log2(x)` 只要一个
  `log2` 核加一次乘法；`fyl2xp1` 是 `log2(1+x)`（小 `x` 要有专门路径，理由同 9.1 的
  小参数路径）；`fpatan` 要 atan 的有理逼近 + 象限/`y=0`/`x=0` 的边界表。
- **准确性口径**：本切片的模型对 280 条黄金向量是 **0 ulp**（全部正确舍入）；硬件在同一组上
  12 条不等（11 条 ±1 ulp、1 条域外回显）。后续切片沿用同一口径。
- **未覆盖**：`|x| > 1` 的域外行为按 ISA 未定义记（模型给连续延拓，硬件回显操作数）；
  `d9 f1..ff` 里非超越的成员（`fsqrt`/`fscale`/`frndint`/`fprem`/…）仍按名拒绝，
  归 S4b 之前那批"可精确计算"的实现。

## 9c. S4c 实测（fpatan）

（本节紧接 §9，占用编号 `9c`；§10 起的编号与内容一律不动。补丁是
`tools/x64lang/patches/d3-s4c-fpatan.patch`，基线 `51efc9f` + S1 + S2 + S3 + S4 + S4a
+ S4a-fix-tests，即 `patch -p1` 链上紧跟 `d3-s4a-fix-tests.patch` 的那一张。本切片只动
`lower.c6` 与 `module.c6`，与 S4b/S4d 的行区域不重叠。）

以下全部是对 `51efc9f` 干净副本按上述顺序 `patch -p1`、`sh build.sh` 通过之后的实测
（`PATH=/usr/bin:/bin`；黄金向量 fixture 由宿主 `/usr/lib/llvm-19/bin/clang` 编出，被举证的
发射/运行路径全程零 clang）。

### 9c.1 做了什么（`fpatan` + 拒绝账）

- **算法**：`atan2(y, x)` 归约成"`|y|`、`|x|` 中较小者对较大者的比值"的反正切——先按指数比
  和尾数比定 `BIG = |y| > |x|`，把指数差 `d` 单独留出（`d ≤ 0`，内核只见 `|t| ≤ 1`），再按
  16 段表心 `c_k = (2k+1)/16` 做最近归约 `u = (t − c)/(1 + t·c)`（`|u| ≤ 1/16`），
  用 dd 系数 Horner 级数 `atan(u) = u·P(u²)`（12 项，首个丢弃项相对 ≈ 2^-127）加
  `atan(c_k)` 的 dd 常数，最后 `BIG` 时取 `π/2 − A`、`x < 0` 时取 `π − A`、乘上 `y` 的符号，
  一次 64 位舍入。参考标准与 §9.1 相同：**正确舍入到 64 位尾数、RNE**，不是"与硬件逐位相同"。
- **复用 S4a**：dd 层（`xt_dadd`/`xt_dmul`/`xt_ddiv`…）与"106 位收成 `XF_ROUND` 要的
  `(hi, lo)`"那段尾巴原样复用；尾巴抽成 `xt_round128` 由 `f2xm1` 与 `fpatan` 共用。这是本
  切片唯一动到 S4a 代码的地方，`f2xm1` 的 200 条已提交行回归 0 失配（见下表）。
- **边角**：`y = ±0`（`x > 0` 给 `±0`，`x < 0` 给 `±π`）、`x = ±0 → ±π/2`、两者都是 0、
  `±Inf` 的四种组合（`π/4`、`3π/4`、`±π/2`）、NaN 与 unnormal 编码（payload 置 quiet 位、
  signaling/unnormal 置 IE）、比值 < 2^-899 的三条极端路径（`BIG → π/2`、`x < 0 → π`、
  否则 `t` 本身按 `d` 的指数）。`|y| > |x|` 的反折必须写成 `π/2 − A` 的 dd 减法（`A` 接近
  `π/2` 时先算 `A` 再取补会丢有效位）。
- **拒绝账（只减不增）**：`WX87_TRANS_REG` 里只放行 member `0`（`f2xm1`）与 `3`（`fpatan`），
  其余 `d9 f1..ff` **仍是硬错误**——没有 `--allow-*`、没有警告、没有可达性白名单。
  `module.c6` 的 `wm_scan_f2xm1` 改名 `wm_scan_trans`，字节过滤接受 `d9 f0` 与 `d9 f3`，
  仍由解码器确认 member 为 0 或 3（纯字节扫描会让静态产物多 5 字节，理由与实测见 §9.1）。
- **四处实现级的坑**（都实测踩到，记给 S4b/S4d）：
  1. **`XF_ROUND` 的第三参数是 80-bit 的偏置指数**（`E = 16383` 起算，helper 直接把它当
     payload 的指数域存，`E < 1` 才走 denormal 的右移路径），不是无偏指数。按无偏传进去会
     被当成 denormal（右移 `1 − ea` 位、指数置 0），表象是"尾数整体移位、指数回到 0"：
     `atan2(1,1) = π/4` 输出成 `00003243f6a8885a308d`。
  2. **`xw_empty_guard` 从局部变量 1 和 2 取两个操作数地址**（它们正是算术 helper 的第二/
     第三个形参位置），不是从调用时传进去的 `pa`/`pb` 取（`pa`/`pb` 只当写结果的临时槽）。
     `fpatan` 只有两个形参，所以必须把目的槽先停到 `XT_MANT`（= 局部 2）；否则第二个检查
     读到垃圾、守卫误触发，整条指令返回 indefinite（`ffffc000000000000000`）。`f2xm1`
     没踩到只是因为它的 dst 与 src 是同一个槽、局部 1 天然就是对的。
  3. **`xw_cmpk(m, op, t, a, k)` 的第 5 个参数是常量**；比较两个局部变量必须用 `xw_cmp`。
     `xw_cmpk(…, XA_EY, XA_EX)` 实际比的是"局部 `EY` 和枚举常量 `XA_EX`(= 71)"，
     `|y| > |x|` 恒真，于是一半向量跑到反方向的比值上，表象是"结果差 2 倍、象限反了"。
  4. **尾巴的借位必须是一补数**：异号（`rl` 与 `rh` 不同号）时
     `hi = hia − hib − [frac≠0]`、`lo = −lo − [frac≠0]`。原来写的 `lo = −lo` 在
     "`lo == 0` 但 `frac != 0`"时把 sticky 丢掉，而这种情况正好包括"高词恰是 2^63"的结果
     （`atan(2^-100)`、`atan2(minsub, minnormal)`）：精确值本该进位改指数，丢 sticky 后停在
     差 1 ulp 处。改成 `lo = −lo − stk` 后两者都对，且 `f2xm1` 的 200 条一条不动。

### 9c.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **仓库里已提交的 200 条 `fpatan` 行 0 失配** | `node tools/x64lang/x87-golden.mjs check --vectors /tmp/s4c/check/vec200.json --got /tmp/s4c/check/a200.txt` → **`N=200 mismatches=0`**（退出 0）。`vec200.json` 就是从仓库 `tools/x64lang/x87-golden.json` 摘出来的 200 条 `fpatan` 行（`out` 列原样保留）；fixture `/tmp/s4c/check/a200.c`（`fldt y` / `fldt x` / `fpatan` / `fstpt`，200 条一组，`-mstackrealign`）→ 直出 **54,916 B** wasm，`node tests/direct_host.mjs a200.wasm --expect-exit 0 --save-out a200.txt` 退出 0、200 行与 `out` 逐字节相同 |
| **自建边角向量 0 失配** | `/tmp/s4c/check/edge64.json`：**N = 64**，`node tools/x64lang/x87-golden.mjs check --vectors /tmp/s4c/check/edge64.json --got /tmp/s4c/check/a64.txt` → **`N=64 mismatches=0`**。覆盖整套象限表（`(±1,±1)`、`(±1,∓1)`）、`y = ±0`/`x = ±0` 的四种组合、两者都 0、`±Inf` 四种组合、NaN/unnormal 编码、`±` 最小 denormal 与最小 normal、`2^±16000` 级巨大/极小比值、`1 − 2^-64` 与近等值、`atan(2^-100)` 这类 sticky 边界。期望值**不用宿主 x87、也不用 JS 浮点**：`/tmp/s4c/proto/gen-edge.mjs` 用 `bc -l`（scale 120）给十进制参考、BigInt 精确有理数运算、最后一次 RNE 舍入到 64 位尾数；该参考先在 200 条已提交行上自校为 `N=200 mismatches=0`，之后才生成这 64 条 |
| **真机执行逐位相同** | 200 + 64 合成一个 fixture `/tmp/s4c/fix/vec.c`（**NV = 264**）→ 直出 **56,124 B** wasm；`node tests/direct_host.mjs /tmp/s4c/fix/vec.wasm --expect-exit 0 --save-out /tmp/s4c/fix/got.txt` 退出 0，**264 行**逐字节等于期望文件（`diff /tmp/s4c/fix/expect.txt /tmp/s4c/fix/got.txt` 空输出）。样本（`y, x → 结果`）：`3fff8000000000000000, 3fff8000000000000000 → 3ffec90fdaa22168c235`（`atan2(1,1) = π/4`）、`3fff8000000000000000, 40638000000000000000 → 3f9b8000000000000000`（`atan(2^-100) = 2^-100`，正确舍入后与输入同值）、`00000000000000000001, 00018000000000000000 → 3fc08000000000000000` |
| **S4a 回归（共用尾巴）** | 同一套 `fldt`/`f2xm1`/`fstpt` fixture 跑仓库里 200 条 `f2xm1` 行：**52,453 B** wasm，`x87-golden.mjs check --vectors /tmp/s4c/check/f2xm1-200.json --got /tmp/s4c/check/c200.txt` → **`N=200 mismatches=0`** |
| **`--survey` 的 x87 桶实测 −1（不是 −4）** | 基线（S1+S2+S3+S4+S4a+S4a-fix-tests）：`refused=12`、`survey refusal x87=12`、`first_refusal=0x00000000110541df`、`refusal_first 0x11054a7a [d9 fa]`；加本切片：`refused=11`、**`survey refusal x87=11`**、`first_refusal=0x000000001105422b`。行数变化：`blocks 19985 → 19986`、`structured 1594 → 1595`、`instructions 80265 → 80267`；其余（`plan=1916 reached=1813 emitted=1916 functions=1921 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 syscalls=503 blocks_model=19986 lifter_blocks=18113`）一字不动。**−1 而不是 −4 的原因**：统计单位是 **function**（`st.nfn_refused`），每个 function 只报它 lowering 里第一处被拒 block 的助记符（§9.2 记作"按 block 记"，说的是后者）。4 个 `fpatan` 站点在 `acosl`(0x541c9)、`asinl`(0x541dc)、`atan2l`(0x541e7)、`atanl`(0x541f0)：`acosl`/`asinl` 里 `fpatan` 之前还有 `fsqrt`（`d9 fa`，0x541c3/0x541da）仍被拒；`atanl` 在可达计划之外（`objdump` 全镜像无 `atanl` 调用点，`catanl` 只调 `atan2l`）——所以只清掉 `atan2l` 这一个 function 的拒绝 |
| **越过了 `0x110541e7`** | 同一镜像直出（不带 `--survey`）：补丁前 `busybox: 0x00000000110541e7 [d9 f3] x87 unsupported by the direct backend`（`atan2l` 整个函数就是 `fldt`/`fldt`/`fpatan`/`ret`，卡在 `fpatan`）；补丁后**不再提 `[d9 f3]`**，下一处拒绝是 `0x0000000011054280 [d9 fc]` = `frndint`（在 `expm1l` 体内，属 S4a′ 那批"可精确计算"的成员，不在本切片范围）——即 4 个 `fpatan` 站点全部离开拒绝清单 |
| 静态单模块逐字节不变 | `/tmp/bb/busybox --argv busybox,--list --soft-mmu`：链上第 6 张之后（补丁前）与加本补丁后都是 **43,040,452 B / sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`**（与 §9.2 记的值一致；该程序不含 `fpatan`，helper 一条都不声明，补丁前后逐字节相同） |
| 单元测试不动 | `c6c -I src -test src/x64/wasm/module.c6` → **`186 test(s), 0 failure(s)`**；另 `blocks` 13、`lower` 4、`encode` 4、`flags` 9、`alu` 23，全 0 failure |
| D2 子集（**这次没跑**） | 提示里的 `bash /tmp/d3s1/out/d2-subset.sh <build>` **已不存在**：`/tmp/d3s1` 整个目录没有，`find /tmp -name d2-subset.sh` 无命中；`51efc9f` 副本的树里也没有（该脚本由 D2 那一轮的构建树自带，不进仓库） |
| 补丁本身 | 全新 `51efc9f` 副本 `patch -p1` S1 → S2 → S3 → S4 → S4a → S4a-fix-tests 全部干净，再接本补丁也干净（**2 文件 +641/−120**，其中 `lower.c6` +605/−104、`module.c6` +36/−16）；`sh build.sh` 通过，`diff -r src` 与施工树**完全相同**；用这份新构建重跑上面三条黄金向量仍全部 `mismatches=0`（wasm 与施工树逐字节相同：54,916 / 52,196 / 52,453 B），静态产物仍 43,040,452 B / 同 sha |

**监控方独立复核**（S4c，另建 `/tmp/ch14`：十一张补丁 + `d3-s5a-tcb` +
`d3-s4c-fpatan` 十三张 `-p1` 全干净、`sh build.sh` 通过；用仓库自带的 200 条
`fpatan` 行重新生成 fixture，`fldt x; fldt y; fpatan; fstpt` 循环 200 行）：
`direct_host.mjs --save-out` 退出 0，**200/200 行与 `out` 逐字节相同（失配 0）**；
同一 fixture 跑宿主 x87 **2/200 与正确舍入不同**。动态对的字面墙前进一格：
`0x110541e7 [d9 f3]` → **`0x11054280 [d9 fc]`（`frndint`）**；静态单模块产物
42,202,113 B / sha256 `fb2f5fa3…` 不变；`wasm/module` 186/0。
（`refused` 12→11、`x87` 12→11：只有一个以 `fpatan` 为首的 block 因此整块通过；
其余 3 个站点所在 block 仍然被别的成员挡着，墙只是往后挪——理由与 §9 的"按 block
记"相同。）

**已记录的一条跨仓约束**：把 `d3-s4c-fpatan` 与 `tools/c6c/rt-free.patch`（真 `free()`）
同时装上时，x64lang 会在静态 busybox 上多打 5 条双释放诊断并段错误（同一棵树用旧
c6c 正常）。也就是说真分配器**暴露了 x64lang 里潜伏的双释放/释放后使用**，这是
x64lang 侧要修的问题，不是 c6c 的分配器错。

### 9c.3 剩下的（S4b/S4d 的起手点）

- **`fyl2x`/`fyl2xp1` 仍是硬错误**（S4b），`fptan`/`fsin`/`fcos`/`fsincos` 归 S4d；
  S4a′ 那批"可精确计算"的成员（`fsqrt`/`fscale`/`frndint`/`fprem`/`fprem1`/`fxtract`/
  `fdecstp`/`fincstp`）是本镜像 `x87=11` 剩下的主因（单 `fsqrt` 就挡住 `acosl`/`asinl`），
  它们清完之后 `atan2l` 这条链才真正贯通。
- **可复用**：§9c.1 的四处坑对 S4b/S4d 全部适用——尤其 `XF_ROUND` 的偏置指数口径与
  `xw_empty_guard` 的局部 1/2 约定，这两个只看结果不看源码查不出来。
- **准确性口径**：本切片对 200 条已提交行 + 64 条自建边角行合计 **264 条全部正确舍入
  （0 ulp）**，与 §9.3 的口径一致。

### 9d S4a′（frndint）实测

补丁是 `tools/x64lang/patches/d3-s4a2-frndint.patch`，基线 `51efc9f` 加上 `d3-s1-libs` →
`d3-s2-modules` → `d3-s3-relocs` → `d3-s4-xadd` → `d3-s4a-f2xm1` → `d3-s4a-fix-tests` →
`d5-s0-data-carve` → `d5-s1-memory` → `d5-s2-code-chunks` → `d5-s2-block-pool` → `d5-s3-plan` →
`d3-s5a-tcb` → `d3-s4c-fpatan` → `d5-s5-heap-ownership` 十四张，即 `patch -p1` 链上紧跟
`d5-s5-heap-ownership.patch` 的那一张（本补丁 10 个 hunk 全部无 offset、无 fuzz）。
它只动 `lower.c6`（+230/−10）与 `module.c6`（+10/−9），不碰 `lift/`、`blocks.c6`、`encode.c6`、
`flags.c6`、`tools/` 与任何既有补丁。以下实测的命令行一律 `PATH=/usr/bin:/bin`、`c6c` 用
`/tmp/c6v/superc/c6c/build/c6c-v2`（它与 `~/.local/bin/c6c` 编出的 `x64lang` 二进制本身不同：
22,549,613 B / 64,403 符号 vs 22,534,023 B / 64,330 符号，但**吐出的 wasm 逐字节相同**——
静态产物同 sha、两份 fixture 同字节，本切片两条路都验过），黄金/边角 fixture
由宿主 `/usr/lib/llvm-19/bin/clang` 编出，被举证的发射与运行路径全程零 clang。

#### 9d.1 做了什么（`frndint` + 拒绝账 + 控制字）

- **参考标准照旧**：80-bit 扩展精度、64-bit 尾数、正确舍入。`frndint` 的答案是整数，本来就
  在 64-bit 尾数里精确可表示，所以这里"正确舍入"与"和硬件逐位相同"第一次重合：200 条已提交
  行同一 fixture 跑宿主 x87 也 **200/200 全同**（对比 §9.2 的 `f2xm1` 是 12/280 不同）。
- **算法：整数算术，不是 f64 近似**。`ST(0) = M·2^(E−16446)` 三个区间自己掉出来：
  `E ≥ 16446` 已是指数非负的整数，**原样返回**（"每个 `|x| ≥ 2^63` 不动"就是这条，不需要
  另设特例）；`E ≤ 16382` 即 `|x| < 1`（denormal 含在内，因为它的字段 0 按架构读作 1），
  整数部分恒为 0，答案只能是 ±0 或 ±1；其余 `f = 16446−E ∈ 1..63`，payload 精确劈成
  `I = M >> f` 与 `rem = M & (2^f−1)`，按 RC 决定 `up`，`res = I + up` 再规范化成
  `res << clz(res)` / 指数 `16446−clz(res)`（`res = 0` 时指数 0，所以 **±0 保留符号**）。
- **仍然走 `XF_ROUND`**：结果精确，`lo = 0`，没有 guard/round/sticky 可舍入，但 payload、
  目的槽的 tag 与异常位依旧从同一个 helper 出来（`res = 0` 对它就是 denormal/zero 路径，
  tag 自动落 ZERO）。`frndint` 自己的 **PE**（丢掉的余项）与 **C1**（幅度变大）在这一步
  并进 `XF_ROUND` 的返回位（bit 5 / bit 9）。
- **控制字（本题的"硬点"，实测结论：不需要新状态）**：direct 后端**早就建模了 x87 控制字**。
  `XM_CW = 0x980` 在模型低地址状态页里，`module.c6` 的复位镜像写 `0x037f`（nearest、64 位
  精度、异常全屏蔽），`fldcw`/`fldenv` 按 `0x1f3f` 掩码写入（RC 在 bit 10..11，掩码保得住；写本节时 bit 6 的强制尚缺，已由 S6p 补上，见 §9f.22），
  `fnstcw`/`fnstenv` 从同一字读回，`XF_ROUND` 的四条算术指令一直是从它取 RC 的。所以
  `frndint` **只是读同一个 `XM_CW`**：没有新增 guest 状态槽，也没有按向量造 RC。代价是
  **fixture 必须先用 `fldcw` 编程**（架构本来如此：`frndint` 没有逐指令舍入模式）。
  实测证据：同一组 6 行（`2.5 / −2.5 / 0.5 / −0.5 / 1.5 / −3.5`，语料里 rc 分别是
  down/down/up/truncate/nearest）**去掉 `fldcw`** 后全部按复位值 nearest 出结果
  （`2 / −2 / +0 / −0 / 2 / −4`），即模式确实来自 guest 控制字而不是任何逐行输入。
  这条不改变其它成员：`fldcw`/`fnstcw`/`fldenv`/`fnstenv` 本来就已实现、**没有新拒绝**。
- **拒绝账（只减不增）**：`WX87_TRANS_REG` 里放行 member `0`（`f2xm1`）、`3`（`fpatan`）与
  **`12`（`d9 fc` = `frndint`）**；其余 `d9 f1..ff` 仍是硬错误——没有 `--allow-*`、没有警告、
  没有可达性白名单。`module.c6` 的 `wm_scan_trans` 字节过滤加 `9d fc` 一对，仍由解码器确认
  member ∈ {0,3,12}（纯字节扫描会让静态产物多字节，理由与实测见 §9.1）。
- **三处实现级的坑（都实测踩到，记给 S4a′ 余下的成员）**：
  1. **member 是 ModRM 的低 4 位，`d9 fc` 是 12 不是 4**。第一版按"第 5 个成员"写成 member `4`，
     构建通过、扫描也通过，但 fixture 的 lift 仍然报 `0x0000000000401061 [d9 fc] x87 unsupported`——
     放行判断根本没命中。`d9 f8..ff` 是 `/0` 的 8 个 rm 值，`f2xm1`=0、`fpatan`=3、
     `frndint`=0xfc&0xf=**12**。
  2. **`half = 2^(f−1)` 不能用 `(2^f − 1) >> 1`**：那是 `2^(f−1) − 1`，于是"恰好半个 ulp"
     被判成"大于半个"，所有 nearest 平局一律向上取整——首轮 200 条里 4 条失配
     （`2.5→3`、`−2.5→−3`、`2^62+0.5→2^62+1` 各两条），表象只是"平局方向反了"。
  3. **unnormal 不能靠"置 quiet 位"变成 indefinite**。80-bit 的 quiet 位是**尾数 bit 62**
     （bit 63 是显式整数位），给 `0x3fff0000000000000001` 置 quiet 位得到的是
     `0x3fff4000000000000001`，不是 indefinite。§9c.1 那句"置 quiet 位正好产生 indefinite"
     只对全 1 指数（NaN）成立；`frndint` 按 §8.4 的 `invalid_ia` 口径（`fsqrt`/`fprem` 那批
     已提交行的约定）给**真 indefinite `0xffffc000000000000000` + IE + C0..C3 = 1**
     （状态字 `0x4701`），并 retag 成 special。宿主 x87 在 204 条边角集上逐位相同，包括这条。

#### 9d.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **仓库里已提交的 200 条 `frndint` 行 0 失配** | `node tools/x64lang/x87-exact-golden.mjs check --vectors /tmp/frnd/fix/v200.json --got /tmp/frnd/fix/got200.txt` → **`N=200 mismatches=0`**（退出 0）。`v200.json` 就是从仓库 `tools/x64lang/x87-exact-golden.json` 摘出来的 200 条 `frndint` 行（50 条/模，`out`/`rc`/`note` 原样保留）。fixture `/tmp/frnd/fix/vec200.c`（`fldcw cw` / `fldt x` / `frndint` / `fstpt out` / `fldcw 0x037f`，200 条一组，控制字 = 0x037f 再置上 rc 左移 10 位，`-mstackrealign`）→ 直出 **51,466 B** wasm，`node tests/direct_host.mjs vec200.wasm --expect-exit 0 --save-out got200.txt` 退出 0，200 行与期望逐字节相同 |
| **补丁前：同一条 fixture 根本 lift 不出来** | 基线链的 `x64lang vec200.elf -o vec200.wasm` → `vec200.elf: 0x0000000000401061 [d9 fc] x87 unsupported by the direct backend`，**没有产物**（所以"补丁前的失配数 = 200/200"的含义是：一行都没发出来） |
| **自建边角向量 0 失配** | `/tmp/frnd/fix/edge.json`：**N = 204**，`node tools/x64lang/x87-exact-golden.mjs check --vectors /tmp/frnd/fix/edge.json --got /tmp/frnd/fix/gote.txt` → **`N=204 mismatches=0`**。覆盖四种模式下的 `±0.5`/`±1.5`/`±2.5`/`±3.5` 平局、`0.5±2^-64`、`1−2^-64`、`0.75`/`0.25`、`2^62+1.5`（奇数平局）、`2^63−0.5 → 2^63`、`2^63`/`±最大有限`/`2^63+1` 原样、最小/最大 denormal、最小 normal、`±0`、`±Inf`、QNaN/sNaN（`payload` 置 quiet 位 + IE）、unnormal（indefinite + `C0..C3=1`）。期望值**不用宿主 x87、也不用 JS 浮点**：`/tmp/frnd/proto/ref.mjs` 全程 BigInt（payload→精确 dyadic→整数商余→按 RC 判→重编码），该参考先在 200 条已提交行上自校为 `N=200 mismatches=0`，之后才生成这 204 条 |
| **真机执行逐位相同** | 200 + 204 合成一个 fixture `/tmp/frnd/fix/vec405.c`（**NV = 404**）→ 直出 **53,923 B** wasm，`direct_host.mjs vec405.wasm --expect-exit 0 --save-out got405.txt` 退出 0，`x87-exact-golden.mjs check --vectors v405.json --got got405.txt` → **`N=404 mismatches=0`**。样本（`x, rc → 结果`）：`3ffe8000000000000000, up → 3fff8000000000000000`（`0.5 → 1`）、`3ffe8000000000000000, nearest → 00000000000000000000`（平局取偶）、`bffe8000000000000000, up → 80000000000000000000`（`−0.5` 向 +∞ 得 **−0**，符号保留）、`4000a000000000000000, nearest → 40008000000000000000`（`2.5 → 2`）、`3fffc000000000000000, nearest → 40008000000000000000`（`1.5 → 2`）、`403dffffffffffffffff, nearest → 403e8000000000000000`（`2^63−0.5 → 2^63`）、`00000000000000000001, up → 3fff8000000000000000`（最小 denormal 向上取到 1）、`403e8000000000000000, * → 403e8000000000000000`（`2^63` 四模式全不动） |
| **同一 fixture 跑宿主 x87 也全同（口径证据）** | `/tmp/frnd/fix/vec200.elf` 与 `vecedge.elf` 是 `-nostdlib -static` 的裸 ELF，直接在本机执行：`./vec200.elf` 的 200 行与模型输出 `diff` **空**，`./vecedge.elf` 的 204 行同样 **空**。也就是说 404 条上"精确参考 = 硬件 = 模型"三者一致——`frndint` 是整数舍入，硬件本来就精确，与 §9.3 的超越函数口径不同 |
| **`--survey` 的 x87 桶 11 → 9** | 基线（十四张链）：`refused=11`、`survey refusal x87=11`、`first_refusal=0x000000001105422b`、`refusal_first 0x11054a7a [d9 fa]`。加本切片：`refused=9`、**`x87=9`**、`first_refusal` 与 `refusal_first` 都不动。行数变化：`blocks 19986 → 19988`、`structured 1595 → 1597`、`instructions 80267 → 80313`；其余（`plan=1916 reached=1813 emitted=1916 functions=1921 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 syscalls=503 blocks_model=19988 lifter_blocks=18113`）一字不动。**−2 而不是 −1 的原因**：统计单位是 **function**（`st.nfn_refused`，每个 function 只报它 lowering 里第一处被拒 block 的助记符）。`objdump` 全镜像只有 3 个 `frndint` 站点：`0x54280`（`exp2l`）、`0x543c5`（`floorl`）、`0x54a69`（`rintl`）；`exp2l` 与 `floorl` 的**首个**被拒 block 就是它，`rintl` 之前还有别的成员，所以清掉 2 个 function 的拒绝 |
| **墙确实往前挪** | 同一镜像直出（不带 `--survey`）：补丁前 `busybox: 0x0000000011054280 [d9 fc] x87 unsupported by the direct backend`；补丁后**不再提 `[d9 fc]`**，新墙是 **`/tmp/dynroot/bin/busybox: 0x000000001105428a [d9 fd] x87 unsupported by the direct backend`**（`d9 fd` = `fscale`，就在 `frndint` 后一条，同属 S4a′ 那批"可精确计算"的成员）。仍然是 `--stats` 打完 `modules=2 relocs=1540 copies=7 plts=7` 之后才拒绝，即动态对的失败点从 `exp2l` 的 `frndint` 挪到了下一条指令。**订正**：§9c.2 把 `0x11054280` 记成"在 `expm1l` 体内"，实测符号边界是 `0x5422b <exp2l>`（`expm1l` 在 `0x541f3`） |
| 静态单模块逐字节不变 | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu` → **42,202,113 B / sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`**，补丁前后 `cmp` 完全相同（该程序不含 `frndint`，helper 一条都不声明） |
| 单元测试不动 | `c6c -I src -test src/x64/wasm/module.c6` → **`186 test(s), 0 failure(s)`**；另 `wasm/blocks` 13、`wasm/lower` 4、`wasm/encode` 4、`wasm/flags` 9，全 0 failure |
| S4a/S4c 回归（同一个 `XF_ROUND` 尾巴与同一次扫描改动） | `f2xm1` 的 200 条：51,783 B wasm，`x87-golden.mjs check` → **`N=200 mismatches=0`**；`fpatan` 的 200 条：53,046 B wasm，→ **`N=200 mismatches=0`** |
| 补丁本身 | 全新 `51efc9f` 副本 `patch -p1` 十四张全部干净，接本补丁也干净（10 个 hunk 全部 `succeeded` 且**无 offset**，**2 文件 +240/−19**）；`sh build.sh` 通过，`diff -r src` 与施工树**完全相同**（除 `patch` 自己留下的 `.orig`）。用这份新构建重跑：200 条 `mismatches=0`、204 条边角 `mismatches=0`，**两份 wasm 与施工树逐字节相同**（51,466 / 51,522 B），静态产物仍 42,202,113 B / 同 sha，`--survey` 仍 `refused=9 x87=9`，墙仍 `0x1105428a [d9 fd]` |

#### 9d.3 剩下的（S4a′ 余下成员与 S4b/S4d 的起手点）

- **新墙是 `d9 fd`（`fscale`，`0x1105428a`）**，就在刚清掉的 `0x11054280` 的下一条
  （`exp2l` 的同一个 block），所以 `fscale` 一落地这段就整块通过。S4a′ 这批还剩 `fsqrt`（`d9 fa`，仍是
  `refusal_first 0x11054a7a`，挡住 `acosl`/`asinl`）、`fscale`、`fprem`、`fprem1`、
  `fxtract`、`fdecstp`、`fincstp` 七个成员。
- **可复用的部分**：§9d.1 的三处坑（member 是低 4 位、`2^(f−1)` 不能由掩码右移得到、
  unnormal 必须显式给 indefinite）对这批全部适用；`fsqrt` 的**平局不可能**与 `fprem` 的
  **C2 部分余数**是它们各自的真难点，不是这套整数骨架能顺手带出来的。
- **准确性口径**：本切片 200 条已提交行 + 204 条自建边角行合计 **404 条全部 0 失配**，且
  宿主 x87 在这 404 条上逐位相同——`frndint` 是"正确舍入 = 硬件"的那一类，与超越函数的
  ±1 ulp 口径要分开记。

### 9e S4a′（`fscale`/`fprem`/`fprem1`/`fsqrt`）实测

补丁是 `tools/x64lang/patches/d3-s4a2-exact.patch`，基线 `51efc9f` 加上 `d3-s1-libs` →
`d3-s2-modules` → `d3-s3-relocs` → `d3-s4-xadd` → `d3-s4a-f2xm1` → `d3-s4a-fix-tests` →
`d5-s0-data-carve` → `d5-s1-memory` → `d5-s2-code-chunks` → `d5-s2-block-pool` → `d5-s3-plan` →
`d3-s5a-tcb` → `d3-s4c-fpatan` → `d5-s5-heap-ownership` → `d3-s4a2-frndint` → `d3-s5b-lea-reach` →
`d3-s5c-loader-seed` → `d3-s5d-relative-reach` → `d3-s5e-tcb-rest` → `d3-s4b-fyl2x` →
`d3-s5f-push-mem` 二十一张，即 **`patch -p1` 链的最后一张：本切片排在 `d3-s5f-push-mem` 之后**
（初版写在 `d3-s5b-lea-reach` 之后，与后落的 `d3-s4b-fyl2x` 在 `XT_*` 枚举、`WX87_TRANS_REG`
派发和 `module.c6` 扫描器上纯增量重叠，本版是把两边合成后的重切；11 个 hunk 全部无 offset、
无 fuzz）。它只动 `lower.c6`（+1001/−14，8 个 hunk）与 `module.c6`（+15/−10，3 个 hunk），
不碰 `lift/`、`blocks.c6`、`encode.c6`、`flags.c6`、`tools/` 与任何既有补丁。以下命令行一律
`PATH=/usr/bin:/bin`、`c6c` 用 `/tmp/c6v/superc/c6c/build/c6c-v2`，黄金/边角 fixture 由宿主
`/usr/lib/llvm-19/bin/clang` 编出，被举证的发射与运行路径全程零 clang。

#### 9e.1 做了什么（四条指令 + 拒绝账）

- **参考标准照旧**：80-bit 扩展精度、64-bit 尾数、正确舍入。这四条都是"整数可精确判定"的
  运算，所以口径不是 ±1 ulp 而是**逐位相同**；`fsqrt` 更是在 200 条已提交行上**连值带符号和
  宿主 x87 逐位一致**（见 9e.2 的"真机执行对照"行）。
- **`fscale`（`d9 fd`）**：`ST(0) = ST(0) * 2^trunc(ST(1))`，截断**与 RC 无关**（那是指令语义，
  不是舍入模式）。做法是先取 `k`（`ST(1)` 的 payload 精确截断进 i64），再看结果指数是否越界：
  越界**不去算 2^k**，直接钳到 ±Inf 或 ±0。`|k| >= 2^15`、`ST(1)` 非整数、`ST(1)` 是 NaN/Inf
  这几种"做不到"的情形按 SDM 的口径给 **C2=1 且 ST(0) 原样不动**（不是钳位）——这一条与宿主
  CPU 不同，见 9e.2 的对照表。乘积本身仍走 `XF_ROUND` 存回：它精确可表示，所以 `lo = 0`，
  目的槽 tag 与 C1/PE 从同一个 helper 出来。
- **`fprem`/`fprem1`（`d9 f8`/`d9 f5`）**：`ST(0) = ST(0) - ST(1)*Q`，`Q` 分别是
  `trunc(ST(0)/ST(1))` 与**最近偶数商**（IEEE 754 remainder）。SDM 的 C2 协议照原样：
  `|Q| <= 2^64-1` 一趟完（C2=0、余数精确，绝不置 PE）；更宽时只留商的**高 64 位**、余数按
  64-bit 尾数舍入并置 C2=1 请调用者再来一次。`C0/C3 = Q[0]/Q[1]`、`C1 = Q[2]`，Q 为负时按
  二补数给。算术是**一次 128/64 恢复除法**：两个 significand 先规范化（denormal 也因此满足
  "除数 bit 63 置位"的前提），`d = py - px` 决定商的位长，宽的那支 `k = bl - 64` 一步除出高
  64 位，余数就是同一次除法的 `r`。
- **`fsqrt`（`d9 fa`）**：`ST(0) = sqrt(ST(0))`，64-bit 尾数、RNE、全 80-bit 范围（denormal
  含在内）。`e = bitlen(M) - 1 + p`、`es = floor(e/2)`、`K = 127 - bitlen(M) + (e & 1)`，
  `K` 可证恒在 **63..127**，于是 `N = M << K` 恰好 127/128 位、它的整数平方根就是结果尾数。
  舍入判据 `N - s^2 > s` 与 `4N > (2s+1)^2` 等价；`N` 是整数时**平局不可能**（参考里那句
  "tie to even (unreachable)" 在这里可证），`s+1 = 2^64` 的进位分支同理**不可达**
  （`K >= 63` 使 `N <= 2^128 - 2^63`，而进位要求 `N >= 2^128 - 2^64 + 1`）——两条都留着，
  但都是死码。`s` 用**从上方逼近的整数牛顿迭代**（就是参考自己的 `isqrt`），初值取 `2^64`
  的第一迭代的闭式 `2^63 + (nh >> 1)`，每趟一次 128/64 除法。负操作数（`-0` 除外）走
  §8.4 的 `invalid_ia`：真 indefinite + IE + `C0..C3 = 1`。
- **共用整数原语**（都与既有 `XF_DIV`/`XF_MUL` 同型）：`xe_div128`（64 步恢复除法）、
  四次 32×32 肢的 64×64→128 乘法、`xe_isqrt`。状态字那侧另有 `xe_swset`/`xe_swsetl`/
  `xe_swsetv`，因为 `XF_SWFIN` **只替换 C1、只粘异常位**，C0/C2/C3 根本不碰，而
  `fprem`/`fprem1`/`fscale` 必须自己把 `C0..C3` 写全（这也是 `frndint`/`f2xm1` 那两张
  没暴露出来的差别：它们只要 C1）。
- **拒绝账（只减不增，且与 S4b 取并集）**：`WX87_TRANS_REG` 放行 member
  `0、1、3、5、8、9、10、12、13`（`f2xm1`/`fyl2x`/`fpatan`/`fprem1`/`fprem`/`fyl2xp1`/
  `fsqrt`/`frndint`/`fscale`，前两条与 `1`/`9` 是 S4b 的）；其余 `d9 f2/f4/f6/f7/fb/fe/ff`
  仍是硬错误——没有 `--allow-*`、没有警告、没有可达性白名单。`module.c6` 的
  `wm_scan_trans` 字节过滤是两片的并集 `d9 f0/f1/f3/f5/f8/f9/fa/fc/fd`，仍由解码器确认
  member ∈ {0,1,3,5,8,9,10,12,13}。helper 序号排在 S4b 之后：`XT_FYL2X=3`、
  `XT_FYL2XP1=4`、`XT_FSCALE=5 … XT_FSQRT=8`、`XT_NHELP=9`，只在扫描命中时才声明，
  所以一条都不发的镜像逐字节不变。
- **六处实现级的坑（都实测踩到，记给后面的人）**：
  1. **`xw_cmpk` 的第 5 个参数是常量**。比较两个局部变量必须用 `xw_cmp`；第一版把
     `ym >= xm` 写成 `xw_cmpk(..., ym, xm)`，它把 `xm` 的**局部编号**当立即数比，
     build 与扫描都通过，`wasm-dis` 里才看见 `i64.ge_u (local.get $n) (i64.const 21)`——
     `fprem` 首轮 200 条里 12 条余数差一个 ulp 就是它。
  2. **`xw_selk` 与 `xw_selk2` 的选择方向相反**：`selk(t,c,k,b) = c?k:b`、
     `selk2(t,c,a,k) = c?a:k`。denormal 的 `p = -16445` 那处把 `selk2` 当 `selk` 用，
     于是**每条**都取了常量分支，`fsqrt` 首轮 197/200 失配。
  3. **denormal 的 significand 必须先规范化再分商**。否则商的位长
     （`bl = d + [My >= Mx]`）与"除数 bit 63 置位"的前提都不成立，`fprem` 第二轮 5 条
     部分余数行整体错。
  4. **"无归约"路径不能直接 `return`**。`|y| < |x|` 时商为 0、答案就是 `y` 本身，但一个
     "值正常而编码是 denormal"的输入按参考要**写回规范形**；1 条边角行
     （`00008000000000000000`）抓到了。
  5. **`xe_invalid` 必须把 `XS_C1` 也放进返回位**。调用方的 `XF_SWFIN` 是**替换** C1 而
     不是累加，于是 `1111` 落到状态字会变成 `1011`（C1 丢）——`fsqrt` 的 65 条 `#IA` 行
     整批差这一个位。
  6. **`xw_addk` 只能加常量**。`k` 是运行期局部量时要用 `xw_bin(ADD)`；`xw_addk(..., px, k)`
     会静默编成加常量（`i64.const 21`），同样是看 `wasm-dis` 才定位到。

#### 9e.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **四条各自的 200 条已提交行 0 失配（值 + 情况位）** | 每条约一条 fixture，`node tools/x64lang/x87-exact-golden.mjs check --vectors <op>.json --got <op>.txt`：`fscale` **`N=200 mismatches=0`**（125,373 B wasm）、`fprem` **`N=200 mismatches=0`**（125,373 B）、`fprem1` **`N=200 mismatches=0`**（125,373 B）、`fsqrt` **`N=200 mismatches=0`**（122,934 B）。四份 `--vectors` 都是从仓库 `tools/x64lang/x87-exact-golden.json` 里按 `op` 摘出来的 200 条（`out`/`flags`/`note` 原样，`counts` 重写）。fixture 是 `fldt`/`fldt`/指令/`fnstsw %ax`/`fstpt` 的裸循环（`-nostdlib -static -ffreestanding -mstackrealign`），`node tests/direct_host.mjs <w>.wasm --expect-exit 0 --save-out <t>.txt` 退出 0。产物比初版大（62,781 → 125,373 B）：`uses_trans` 是整组开关，S4b 的两条对数体在同一组里一起发 |
| **C2 双向都对** | `fprem` 与 `fprem1` 的 200 条里各 **67 条 C2=1**（部分归约）与 133 条 C2=0，检查器比对的是整字节 `fnstsw` 的 `c0c1c2c3` 四位，所以 C2=1/0 都逐条验过，不是只看值 |
| **自建边角向量 0 失配** | `/tmp/s4a2x/fix/e_*.json`（期望值全部由仓库自带的 `x87-exact-golden.mjs` 求值器算，不用宿主 x87、不用 JS 浮点）：`fscale` **N=42 / 0**、`fprem` **N=61 / 0**、`fprem1` **N=61 / 0**、`fsqrt` **N=26 / 0**。覆盖：`fscale` 的 `k=0/±1/±2^15/±(2^15-1)`、钳位到 ±Inf/±0 的两端、`ST(1)=NaN/Inf`、`y=±0/±Inf/NaN/unnormal`；`fprem(1)` 的零被除数/零除数/任一侧 `±Inf`/任一侧 NaN/unnormal、整除（余 0）、`|y|<|x|`（截断商 0 与 fprem1 的 `|y|>|x|/2` 一支）、`Q = 2^64-1`（最大完整商）与 `Q = 2^64 / 2^64+1 / 2^64+2^63 / 2^65-1`（部分归约边界）、负数商的二补数 `C0/C1/C3`、denormal 两侧、`2^-16446` 级"半个 denormal ulp"的舍入；`fsqrt` 的 `±0`/`±Inf`/QNaN/负操作数、`1/2/3/4/4.5/0.25/0.5`、`1-2^-64`、最小/最大 denormal、指数偶数的 denormal（精确根）、最小 normal、`2^16382`/`2^16383`/最大有限。`fprem`/`fprem1` 的边角里各 **19/61 条 C2=1** |
| **补丁前这四条根本 lift 不出来** | 整合基线（二十一张链，S4b 已在）：同一条 `fscale` fixture 直接拒 **`vec_fscale.elf: 0x000000000040107b [d9 fd] x87 unsupported by the direct backend`**；镜像对 `--survey` 是 **`refused=7`**、**`survey refusal x87=7`**、`first_refusal=0x000000001105422b`、`refusal_first 0x11054a7a [d9 fa]`（只有 module 1 拒绝，module 0 是 0）。所以"补丁前的失配数 = 200/200"的含义是一行都没发出来；加本片之后这 7 个 function 全部发射（`refused=0`） |
| **真机执行对照（口径证据）** | 四份 fixture 都是裸 ELF，可直接在本机跑：`fsqrt` **200 行值与模型逐位相同**（0 条值差），差的 122 行只在情况位——57 行 inexact 根宿主置 C1=1、65 行 `#IA` 宿主给 `C0..C3=0`，而**已提交参考两者都钉成 `0100…/1111`**；`fscale` 25 行值差，**全部是 C2=1 那批**（宿主钳位成 ±Inf/±0，参考按 SDM 给"原样不动 + C2=1"）；`fprem`/`fprem1` 各 54 行值差，**全部是 C2=1 的部分归约行**（SDM 明确说部分余数的分块是实现自定），另有 41/58 行只差 `C0/C1/C3` 的商位含义。三类差异都在"参考自己选的、SDM 留给实现的那几位"上，**已提交语料是唯一判据**，模型与语料 0 失配 |
| **`--survey` 的 x87 桶 9 → 2 → 0** | 初版（十六张链）把 `refused=9` / `survey refusal x87=9` 打成 `refused=2`、`x87=2`（只剩 `fyl2x`/`fyl2xp1`）。**整合版（二十一张 + 本片，S4b 已在链上）把这一桶清零**：`x64lang /tmp/dynroot/bin/busybox --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 --backend=direct --soft-mmu --survey` → **`refused=0`**，`survey refusal x87=` **整行不存在**，`first_refusal=0x0000000000000000`，module 0 / module 1 都是 `refused=0`；同级读数 `plan=4192 reached=3860 emitted=4192 functions=4197 blocks=59369 structured=3143 dispatcher=1049 instructions=231740 syscalls=504`。中间值（跨树实测点 9 → 7 → 2 → 0）与每一步的墙见 `docs/x64lang-patch-chain.md` §5 |
| **墙没了：整对镜像发射完成，运行期停在非 x87 的一处** | 同一镜像对直出（不带 `--survey`）：`0x000000001105428a [d9 fd] x87 unsupported by the direct backend` 不再出现，产物 **30,467,808 B wasm**、`unsupported_insns=0`、`modules=2 relocs=1540 copies=7 plts=7`。真机跑 `node tests/direct_host.mjs dyn.wasm --expect-exit 1` → **`guest trap at 0x0000000011041453 reason 4 (unknown control-flow target)`，exit 132**：该地址是 libc `__cstart`（`0x1104142b`）+0x28 的 `41 ff d4` = `call *%r12`，而 `r12` 是 `0x41437` 的 `mov %rdi,%r12`（`__libc_start_main` 传进来的 `main` 指针）；`__cstart` 自己是在 `0x1104148d` 被 `lea -0x5e(%rip),%rax` + `jmp *%rax` 进去的，`main` 则由 busybox `_start` 的 `lea 0x600(%rip),%rdi`（= `0x7505`）当**函数指针实参**交出。这种"只被值命名"的函数按 §4.2b 的 `cand`/`skip` 规则不进计划，所以派发表里没有它——这是**还没归属的基线决定**（`docs/x64lang-s5-tcb-argv-plan.md` §4.2b 末段、§5 风险 2 已记"不带 `--lift-all` 时先撞 `call *%r12`"），不是 x87 的墙，也不由本切片拥有 |
| 静态单模块逐字节不变 | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu --stats` → **42,202,113 B / sha256 `7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e`**（S5f 落地后的值；本片不移动它），五条 `--stats` 行逐字不变（`funcs=3921 blocks=75178 instructions=273379 … coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`、`modules=1 relocs=0 copies=0 plts=0`）。该程序四条都不含，helper 一条都不声明，`cmp` 与二十一张链上的产物完全相同；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| 单元测试不动 | `c6c -I src -test src/x64/wasm/module.c6` → **`186 test(s), 0 failure(s)`**；另 `wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23、`lift` 512、`link` 52、`decode` 129、`elf` 20，全 0 failure |
| S4a/S4a′/S4b 回归 | `frndint` **200/0**、`f2xm1` **200/0**、`fpatan` **200/0**、`fyl2x` **200/0**、`fyl2xp1` **200/0**（`frndint` 走 `x87-exact-golden.mjs`，另外三条走 `x87-golden.mjs`；`fyl2x`/`fyl2xp1` 的向量是 §9f 那两条 200 条 fixture 的 `out` 列；`fpatan` 的 fixture 压栈顺序是 `fldt x` 后 `fldt y`，即 `ST(1)=y`、`ST(0)=x`，压反会得到 `atan2` 另一半分支） |
| S5f 的 `push m` 最小复现仍然过 | `/tmp/pr_pm.c` 两种形态都还是 **exit 136**：`x64lang /tmp/pr_pm.elf --backend=direct` 与 `--backend=direct --soft-mmu` 各出一份 wasm，`direct_host.mjs --expect-exit 136` 两次 `ok`（`push %rax; push (%rsp)` 读到的是移动前 `rsp` 指的那个字） |
| 补丁本身（全新副本） | 干净 `51efc9f` 副本 → 二十一张 `-p1` 全部 `succeeded`（无 `.rej`/`.orig`）→ 接本补丁 **11 个 hunk 全部 `succeeded`、零 offset、零 fuzz**（2 文件 +1016/−24）；`sh build.sh` 通过，`diff -r src` 与施工树**完全相同**，`cmp` 两份 `x64lang` 二进制**完全相同**（24,788,104 B，sha256 `106a4315…`）。用这份新二进制重跑：四条 **200/200/200/200 全 0 失配**、静态产物仍 42,202,113 B / 同 sha、`--survey` 仍 `refused=0`、动态产物 `cmp` 同 sha 且运行期诊断同字 |
| 405 applet 逐字节 | `X64LANG_BIN=<本片构建> node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → **`applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`**；工具按 stamp 重建的 `build/parity/guest.wasm` 仍是 **42,278,564 B / sha256 `2a5c8d53…`**，与本片之前同一个产物（四条指令在那个程序里同样没有站点） |

#### 9e.3 剩下的（组内余下成员与 S4b/S4d 的起手点）

- `d9 f0..ff` 组里已落地 9 个：`f2xm1`（§9）、`fpatan`（§9c）、`frndint`（§9d）、
  `fyl2x`/`fyl2xp1`（§9f，S4b，排在本片**之前**）、`fscale`/`fprem`/`fprem1`/`fsqrt`（本节）。
  **仍然拒绝**的是 `fxtract`（`d9 f4`）、`fdecstp`（`d9 f6`）、`fincstp`（`d9 f7`）、
  `fptan`（`d9 f2`）、`fsincos`（`d9 fb`）、`fsin`（`d9 fe`）、`fcos`（`d9 ff`）。
- **这七个在镜像里零站点**（§8.4 的站点表：`fxtract`/`fdecstp`/`fincstp`/`fptan`/`fsincos`/
  `fsin`/`fcos` 全为 0；组内真正在用只有 `f2xm1` 4、`fyl2x` 4、`fpatan` 4、`fprem1` 2、
  `fscale` 2、`fsqrt` 3、`frndint` 3、`fprem` 1、`fyl2xp1` 1）。所以本片之后 **x87 侧没有
  挡路的成员了**：镜像对的 x87 拒绝归零（9e.2 的 `--survey` 行），下一处墙是非 x87 的
  `call *%r12`；剩下七个只影响"通用性"（`fxtract`/`fdecstp`/`fincstp` 语料里已有 200/8/8 条
  已提交行，谁接谁补）。
- **准确性口径**：本切片四条合计 800 条已提交行 + 190 条自建边角行**全部 0 失配**；
  `fsqrt` 的 200 条与宿主 x87 **逐位相同**，`fscale`/`fprem`/`fprem1` 与宿主只在
  "参考自己选的、SDM 留给实现的那几位"上不同（9e.2 的对照行），与 §9.3 的 ±1 ulp 口径不同。

### 9f S4b（`fyl2x`/`fyl2xp1`）实测

补丁是 `tools/x64lang/patches/d3-s4b-fyl2x.patch`，基线 `51efc9f` 加上 `d3-s1-libs` →
`d3-s2-modules` → `d3-s3-relocs` → `d3-s4-xadd` → `d3-s4a-f2xm1` → `d3-s4a-fix-tests` →
`d5-s0-data-carve` → `d5-s1-memory` → `d5-s2-code-chunks` → `d5-s2-block-pool` → `d5-s3-plan` →
`d3-s5a-tcb` → `d3-s4c-fpatan` → `d5-s5-heap-ownership` → `d3-s5b-lea-reach` 十五张，即
`patch -p1` 链上紧跟 `d3-s5b-lea-reach.patch` 的那一张（本补丁 10 个 hunk 全部干净贴入，
无 fuzz）。它只动 `lower.c6`（+723/−3，6 个 hunk）与 `module.c6`（+12/−8，4 个 hunk），
不碰 `lift/`、`blocks.c6`、`encode.c6`、`flags.c6`、`alu.c6`、`tools/` 与任何既有补丁。
新增的函数全是新名字（`xb_fyl2x`、`xb_fyl2xp1`、`xl_log2_nd`、`xl_log2_mn`、
`xl_reduce_payload`、`xl_normalise_dd`、`xl_split_y`、`xl_mul_round`、`xl_store_ret`、
`xl_ret_zero`/`xl_ret_inf`/`xl_ret_invalid`、`xl_nan_unnormal`），既有文本只改了
`XTransHelper` 枚举尾、`xw_x87_trans` 里两处 member 判断、`wl_xt_helpers` 的调用表——
所以同一区域落地的其它切片（`f2xm1`/`fpatan`/`frndint` 的助手、`XT_*` 常量表）按 offset
集成，而不是冲突。

#### 9f.1 做了什么（两条指令，一个核）

- **参考标准照旧**：80-bit 扩展精度、64-bit 尾数、正确舍入（RNE），全指数范围。这**不是**
  "和硬件逐位相同"（SDM 对这两条只承诺 ~1 ulp）：200 条已提交行里各有 **11 条**与本机 x87
  不同，差的是硬件那一侧，模型给的是正确舍入值。
- **归约**：`x = M·2^(E−16446)` 先规约成 `m ∈ [1/√2, √2)` 加二进制指数 `n`，于是
  `log2(x) = n + log2(m)`；`log2(m) = (2/ln2)·atanh(t)`，`t = (m−1)/(m+1) ∈ (−0.172, 0.172]`，
  幂级数 `Σ t^(2j+1)/(2j+1)` 收敛到 2^-106 只需 25 项。系数 `1/(2j+1)` 以 double-double
  成对存放、**全正**，Horner 求和不会相消；`2/ln2` 与 `1/ln2` 也各存成一对。
- **最后一次乘法也走 double-double**：`y` 的尾数拆成 `YH + YL`（`XL_YH/XL_YL`，
  **不能**复用 `XT_MH/XT_ML`——对数核要拿那两个槽当暂存，第一版这么写直接踩
  `float unrepresentable in integer range`），`y·log2` 一次 `xt_dmul` 成 106 位，
  再交给 S4a 的 `xt_round128` + `XF_ROUND` **只舍入一次**（`XL_NY` 折进指数）。
  两条指令的差别只在这里：`fyl2x` 是 `y·log2(x)`，`fyl2xp1` 是 `y·log2(1+x)`。
- **`fyl2xp1` 必须有自己的小 `|x|` 路径**，因为 `1+x` 在 `|x| < 2^-53` 时根本进不了
  double-double 的 106 位窗口（`1+x` 的高位字把 `x` 整个吞掉）。所以分三段：
  1. `1+x` 落在 `[1/√2, √2)` 时核拿到的是 **`num = x`（payload 精确拆出的 dd）与
     `den = x+2`**，`n = 0`——这正是把 `xl_log2` 拆成 `xl_log2_nd`/`xl_log2_mn` 两份的原因；
  2. `|x| < 2^-80`：`log2(1+x) = x·log2(e)·(1 − x/2 + …)`，修正量低于 2^-81 相对误差，
     答案就是**精确舍入的 `x·log2(e)`**（注意这里用的是 `1/ln2`，不是 `2/ln2`——
     那个 ×2 已经在把 `x` 规约成 64 位尾数时花掉了）；
  3. `|x| ≥ 2^854`：`1+x` 与 `x` 的相对差 < 2^-854，比"结果 ≥ 854 时的半个 ulp"低五百多
     位，所以 `log2(1+x)` 与 `log2(x)` 舍入到同一个值；这一段走 **payload 规约器**
     （`xl_reduce_payload` + `xl_log2_mn`），因为 f64 到 2^1024 就顶住了，而这里的 `x` 最大
     到 2^16383。
- **边角口径（与已提交黄金一致，逐条实测）**：`fyl2x` 的 `x = 0` → `−inf` 且 `y = 0` 时是
  `0·inf` → invalid；`x < 0`/`−inf` → invalid（indefinite）；`x = +inf` → `±inf`（按 `y` 的
  符号）；`y` 无限 → `±inf`（按 `y·log2(x)` 的符号，`x = 1` 时是 `0·inf` → invalid）。
  结果为**精确零**的那些行按已提交口径写 **+0**（`fyl2x` 的 `x = 1`、`fyl2xp1` 的 `x = 0`），
  其余 `y = 0` 的行按 `sign(y) xor (log2 < 0)` 给 `±0`。`fyl2xp1` 的 `x = −1` 是 `log2(0)` →
  `−inf` 且置 #Z，`x < −1` → invalid，`x ∈ (−1, 0)` 是正常负数、走通用路径。
- **四处实现级的坑（都实测踩到，记给后面同组的成员）**：
  1. **f64 位型只有正数才按数值排序**。第一版窗口判断用 `WOP_I64_GE_S` 直接比
     `XT_XH` 与 `√2−1` 的位型，负数全部判错（`x < 0` 一路走成"窗口内"）。改成
     `|1+x|` 的窗口判断：`AND 0x7fff…` 取高字、`GE_U` 比 `ROOTHI`、`GT_U` 比 `ROOTMAG`
     再与符号与、最后 `OR`。
  2. **`xl_normalise_dd` 不能无条件减指数**：精确 2 的幂的 dd 是 `(2^k, 0)`，对零低字减
     指数会把符号位"发明"成一个巨大数值（首轮 13 条失配就是这么来的），两个减法都要
     `xw_cmpk(EQ, XT_XL, 0)` + `xw_sel` 兜住。
  3. **常量要用 `xw_bink`，不是 `xw_bin`**：`xw_bin` 的第 3/4 个参数是本地槽、第四个是
     槽号；把常量 `0x0010000000000000` 当槽传进去，编译器不报错、运行时读到别的槽——
     换 `xw_bink` 后那 13 条失配全消。
  4. **`1+x` 在 f64 里装不下就别装**：`fyl2xp1` 的通用路径用 `xt_dadd(1, x)` 建 `1+x`，
     而 `x ≥ 2^1024` 的 payload 压根没法变成 f64（第一版对 `x = 2^16383` 输出
     `log2(1.5)` 这种胡话，边角集一眼看穿）。这就是上面第 3 段 payload 路径的由来。

#### 9f.2 验收

| 验收 | 命令 / 事实 |
|---|---|
| **仓库里已提交的 200 条 `fyl2x` 行 0 失配** | `/tmp/s4b/fix/fyl2x.c`（`fldt y` / `fldt x` / `fyl2x` / `fstpt` 十条一组循环，200 行，`-mstackrealign -nostdlib -static -ffreestanding`，宿主 `/usr/lib/llvm-19/bin/clang`）→ `x64lang fix/fyl2x.elf -o fix/fyl2x.f4.wasm` 直出 **115,683 B** wasm，`node tests/direct_host.mjs … --expect-exit 0 --save-out fix/fyl2x.f4.txt` 退出 0，`node tools/x64lang/x87-golden.mjs check --vectors fix/fyl2x.vec.json --got fix/fyl2x.f4.txt` → **`N=200 mismatches=0`**（`fyl2x.vec.json` 由同一份 200 条黄金行转成 vector 格式，`op/in/out/note` 原样） |
| **仓库里已提交的 200 条 `fyl2xp1` 行 0 失配** | 同一套 fixture/harness 的 `fyl2xp1` 版 → **115,683 B** wasm → **`N=200 mismatches=0`** |
| **硬件差 11/200**（口径证据） | 两个 fixture 的裸 ELF 直接在本机执行（`./fyl2x.elf` / `./fyl2xp1.elf`，`-nostdlib -static`）与黄金 `out` 逐条比：各 **11 条不同**，且不同处就是硬件差 1 ulp 的那些行；模型 200/200 全等于黄金。所以"模型 = 正确舍入"、"硬件 = ±1 ulp"，两者要分开记 |
| **边角集 `fyl2x` N=35 0 失配** | `/tmp/s4b/edge/fyl2x.*`：`x` 极接近 1（`1±2^-63/2^-64`、`1±2^-11`）、denormal（最小/3 倍/`3·2^-16446`）、最小 normal、`2^16383`、`±0`、`x<0`、`−inf`、QNaN/sNaN、`y = ±0`（含 `x<1` 翻符号）、`y = ±inf`、`y = 2^±16383`、`2^16383·2^16383` 溢出。期望值：17 条来自**独立参考**（Decimal 90 位算 `log2`、乘 `y`、一次 64-bit RNE 舍入——含 denormal/溢出全范围），18 条由 SDM 固定的走宿主探针；`node tools/x64lang/x87-golden.mjs check --vectors fyl2x.vec.json --got fyl2x.f4.txt` → **`N=35 mismatches=0`** |
| **边角集 `fyl2xp1` N=33 0 失配** | 同一口径：21 条独立参考 + 12 条探针。覆盖 `x = ±0`、`x = ±2^-64`（走 `num/den` 直通路径）、`x = ±2^-70`（深小路径）、最小 denormal、`x = 1−2^-64`/`1−2^-63`、`x = √2−1` 与 `(√2−1)−2^-63`（窗口边界）、`x = 1`、`x = −0.5`、`x = −1+2^-63`、`0.5`、最小 normal、`2^16383`、溢出、`±inf`、QNaN/sNaN、`x = −1`/`−1.5`/`−2`、`y = ±0`、`y = +inf`。→ **`N=33 mismatches=0`** |
| **与硬件不同处逐条有解释** | `fyl2x` 差 **1** 条：`x=1, y=−0`——已提交口径把"精确零乘积"写成 **+0**，本机 x87 给 −0（黄金行 35 的 `x=3, y=+0` 也是同一条口径）。`fyl2xp1` 差 **6** 条：`x=−0, y=1` 与 `x=+0, y=−0` 同上（口径写 +0，硬件 −0）；`x=1−2^-63` 是 **1 ulp** 舍入差；`x=−1`/`x=−1.5`/`x=−2` 是 **SDM 与这台机器不一致**——SDM 说 `−1` 给 `−inf` 且置 #Z、`< −1` 给 indefinite，本机 x87 却把操作数原样留在 `ST(0)`（`0xbfff8…`/`0xc000c…`/`0xc0008…`，实测三条都是"输入即输出"），模型按 SDM 走 |
| **补丁前：同一 fixture 根本 lift 不出来** | 基线链上 `x64lang fyl2x.elf -o …` → `0x0000000000401061 [d9 f1] x87 unsupported by the direct backend`，没有产物（`fyl2xp1` 版同理，`[d9 f9]`） |
| **`--survey` 的 x87 桶 9 → 7** | 基线（十五张链，`before` 树）：`survey backend=direct plan=1916 reached=1815 emitted=1916 functions=1921 blocks=19988 structured=1597 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 refused=9 instructions=80313 syscalls=503 blocks_model=19988 lifter_blocks=18113 first_refusal=0x000000001105422b`、`survey refusal_first 0x11054a7a [d9 fa]`、`survey refusal x87=9`。加本切片：**`refused=7`**、**`x87=7`**，`blocks_model=19992`（+4）、`structured=1599`（+2）、`instructions=80321`（+8），其余一字不动（`first_refusal`/`refusal_first` 也不动）。**−2 而不是 −5 的原因**：统计单位是 **function**（`st.nfn_refused`），而镜像里 5 个站点只落在 4 个函数——`objdump` 全镜像：`fyl2x` 4 处（`log10l@549c1`、`log1pl@549e1`、`log2l@549ea`、`logl@549f3`）、`fyl2xp1` 1 处（`log1pl@549da`）。**`log10l` 与 `log2l` 根本不在这个 plan 里**（实测：把 `log1pl` 的两个站点也中和掉，`before` 的下一条拒绝是 `0x00000000110549f3 [d9 f1]`，也就是 `logl`，而 `0x549ea` 的 `log2l` 没先冒出来），所以真正被清掉的是 **`log1pl`（`fyl2x`+`fyl2xp1` 各一处）与 `logl`（`fyl2x`）**，正好 2 个 function |
| **墙：原镜像不动，中性化后整块过去** | 同一镜像直出（`--stats -o`）：补丁前后**都是** `x64lang: stats backend=direct modules=2 relocs=1540 copies=7 plts=7` 之后 `/tmp/dynroot/bin/busybox: 0x000000001105428a [d9 fd] x87 unsupported by the direct backend`（`d9 fd` = `fscale`，`exp2l` 体内，属 S4d；它在 `0x5428a`，比 4 个 log 函数（`0x549bb` 起）**更靠前**，所以发射顺序上先撞它）。把 libc 里 8 个 S4d 站点（`fsqrt`×3、`fscale`×2、`fprem`、`fprem1`×2）原位换成 `d9 ee`（`fldz`，同长度、不增删指令）后：补丁前新墙是 **`/tmp/dynroot/bin/busybox: 0x00000000110549da [d9 f9] x87 unsupported by the direct backend`**（正是 `log1pl` 的 `fyl2xp1`），补丁后**整对镜像发射完成**：`x64lang: wrote /tmp/xa.wasm (9691746 bytes of wasm)`、`direct_functions=1815 direct_insns=76180 unsupported_insns=0`。即 S4b 之后这对镜像的 x87 拒绝只剩 S4d 那一组 |
| 静态单模块逐字节不变 | `x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o …` → **42,202,113 B / sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`**，与补丁前逐字节相同（该程序不含 `fyl2x`/`fyl2xp1`，扫描不声明 helper，一条都不多发） |
| 单元测试不动 | `c6c -I src -test src/x64/wasm/module.c6` → **`186 test(s), 0 failure(s)`**；另 `wasm/lower` **4/0**、`wasm/blocks` **13/0**、`wasm/encode` **4/0**、`wasm/flags` **9/0**、`wasm/alu` **23/0** |
| 既有语料回归 | `f2xm1` 200 条 → **`N=200 mismatches=0`**；`fpatan` 200 条 → **`N=200 mismatches=0`**；`frndint` 200 条（`/tmp/frnd/fix/v200.json`）→ **`N=200 mismatches=0`** |
| **补语料后 `fyl2xp1` 全输入域对拍（§9f.4）** | 语料 800 → **876** 行（`fyl2xp1` 200 → 276，只追加，前 800 行逐字节不动），sha256 **`8d5931a9487563e5aa66e5e5d1f06bc74b291504133b556f2564c61416533137`**；四条 fixture 同口径重跑：`f2xm1` **200/0**、`fyl2x` **200/0**、`fyl2xp1` **276/1**、`fpatan` **200/0**；`fyl2xp1` 的 `|x| ≥ 2^854` **21 行 0 失配**、`|x| ≥ 2^917`（真 payload 段）**16 行 0 失配**、`2^1024`/`2^2048`/`2^16383`/最大有限数/溢出到 ±∞/次正规结果全在里面。唯一失配是 `x = −1, y = −2` 的符号位（期望 `0x7fff8000000000000000`、实得 `0xffff8000000000000000`），**未改 `lower.c6`**，见 §9f.4.3 |
| 补丁本身 | 全新副本贴完十五张后再 `patch -p1` 本补丁：`patching file src/x64/wasm/lower.c6` / `patching file src/x64/wasm/module.c6`，`diff -r src` 与施工树**完全相同**；`sh build.sh` → **22,800,621 B / 64,649 符号**。用这份新构建重跑：200+200 条 `mismatches=0`、边角集 35/33 条 `mismatches=0`（与施工树逐字节同输出）、静态产物仍 42,202,113 B / 同 sha、`--survey` 仍 `refused=7 x87=7` |

#### 9f.3 剩下的

- **新墙还是 `d9 fd`（`fscale`，`0x1105428a`）**，属 S4d；`x87` 桶剩的 7 个 function 全部来自
  S4d 那组指令（`fsqrt` 仍在 `refusal_first 0x11054a7a` 挡着 `acosl`/`asinl`，另有 `fscale`、
  `fprem`、`fprem1`）。S4d 一落地这段就整块通过——上面的中性化实验已经把"只剩 S4d"证到位。
- **覆盖缺口已补上（§9f.4）**：`fyl2xp1` 的 200 条里 `x` 的指数字段原本最大只到 `16447`
  （`|x| < 4`），`2^854 ≤ |x|` 那一段（包括 f64 顶不住的 `|x| ≥ 2^1024`）**一条都没有**，
  所以本切片的第 3 段 payload 路径当时只能靠自建边角集举证（第一版对 `x = 2^16383` 输出
  `log2(1.5)`）。现在语料**只追加**了 76 行全输入域 `fyl2xp1`（`2^-855` 到最大有限数、
  `2^1024`/`2^2048`/`2^16383`、`−1` 与 `< −1`、`±0`、NaN/±Inf），行数 800 → **876**，
  已提交的 800 行逐字节没动；对拍 **275/276**，唯一失配是 `x = −1, y < 0` 的符号位
  （真失配，本切片不改 `lower.c6`，见 §9f.4.3）。
- **三处口径要一直分开记**：(1) 已提交黄金对"精确零乘积"写 +0（`fyl2x` 的 `x=1`、
  `fyl2xp1` 的 `x=0`），与本机硬件的 `±0` 不同；(2) 本机 x87 对 `fyl2xp1` 的 `x ≤ −1`
  把操作数原样留在栈顶，SDM 说 `−inf`(#Z)/indefinite(#IA)，模型按 SDM（但 `x = −1` 且
  `y < 0` 时模型给 −∞、同补丁的 `fyl2x` 同构分支给 +∞，见 §9f.4.3）；(3) 其余差异是
  ±1 ulp 的舍入差。三者在 §9f.2 的"与硬件不同处逐条有解释"一行里各自点名。

#### 9f.4 补语料：`fyl2xp1` 全输入域（append-only，800 → 876 行）

`tools/x64lang/x87-golden.mjs` 加了一个**只追加**的补充池 `fyl2xp1WidePool()`：四条指令
各自的 200 条基础块照原种子、原顺序生成，一条不改；76 行新行统一放在四个基础块之后，
所以行号与字节都不挪，只有 `fyl2xp1` 从 200 行变成 276 行。文件头新增
`supplement.fyl2xp1_wide = 76`（连同六个桶的行数与理由），`counts`/`policy` 跟着重算；
`seed`/`n_per_op`/`bc` 不动（`bc` 仍是一次批量调用、`scale=60`）。

| 项 | 补前 | 补后 |
|---|---|---|
| 行数 `f2xm1`/`fyl2x`/`fyl2xp1`/`fpatan` | 200 / 200 / **200** / 200 = 800 | 200 / 200 / **276** / 200 = **876** |
| 文件 | 158,785 B，sha256 `adc0cacc90843eaf4a3ad2a68c183920de241a0aa9550b996036ec807f01adcc` | **177,467 B，sha256 `8d5931a9487563e5aa66e5e5d1f06bc74b291504133b556f2564c61416533137`** |
| 前 800 行 | — | 逐条 `JSON.stringify` 与旧文件相同（差异 **0**；前 800 行的行内容聚合 sha256 两边都是 `8e8ce4bb7c4ce605f24124b62ca62435bd87189e969efed40a4e25f9bc74f2aa`） |
| 确定性 | — | 两次独立 `gen --n 200` 与已提交文件三者 `cmp` 逐字节相同（同为 `8d5931a9…`），`check-x87-golden.mjs` 的 no-drift 腿也复现同一 sha |
| 生成器自检 | 42 条断言 | **42 条断言全过**（`MIN_SELFTEST_ASSERTIONS = 72` 不变，补充池不进自检的唯一性块） |

##### 覆盖：76 行（行号 800–875，全部 `fyl2xp1`）

| 段 | 行数 | 覆盖 |
|---|---:|---|
| small | 16 | `±2^-855`、`±2^-854`、`2^-854·(1±2^-63/2^-64)`、`±2^-853`、`±2^-80`（`XT_LOG_SMALL_EF` 两侧）、`±2^-80·(1+2^-63)`、`±0` 的三种组合 |
| mid | 12 | `2^65`（旧语料最大 `|x|` 之上）、`2^80`（`XT_LOG_LARGE_EF`）、`2^81`、`2^128`、`2^512`、`0xdeadbeefcafebabe·2^300`、`1.5·2^500`、`1.5`、`2^854`、`2^854·(1+2^-63)`、`2^900`、`2^916`（比 payload 阈值低一个 binade） |
| huge | 14 | `2^917`（`E = 17300`，payload 段第一格）与 `2^917+2^854`、`2^918`、`2^1024`、`2^2048`、`2^16383`、最大有限数、`2^16383·2^16380` 溢出到 ±∞ 两条、`2^917·2^-16440`（次正规结果）、`2^917·(−1)`、`2^1024·2^16380` 溢出、`2^854·(−3)` |
| near-1 | 4 | `1−2^-63`、`1+2^-63`（最小上步）、`(1+2^-63)·3`、`1−2^-10` |
| singular | 10 | `−1` 与 `y = 1/−2/+0/2^-16440`、`−(1+2^-63)`（网格上最接近 −1 的 `< −1`）、`−1.5`、`−2`、`−2^63`、`−2^2048`、`−最大有限数` |
| non-finite | 20 | `±Inf` 与 `±Inf` 的全组合（含 `0·∞ → indefinite`）、x/y 两侧的 qNaN/sNaN（payload 保留、被静默）、`2^1024·∞`、`±0·∞`、`y = −0` 的 `∓0` 乘积 |

指数字段口径：`|x| ≥ 2^854`（`E ≥ 17237`）**21 行**，`|x| ≥ 2^917`（`E ≥ 17300`，即代码里
**真正的** payload 段）**16 行**，`|x| ≥ 2^1024` **11 行**；最大 `x` 的指数字段 `32766`
（`2^16383`）与最大有限数都在，最小非零 `|x|` 是 `2^-855`。输出侧新增：∞ **17**、NaN
**18**（其中 indefinite `0xffffc000000000000000` **12**、被静默的 NaN 操作数 **6**）、
`−0` **9**、次正规 **19**；非有限输入共 **20 个操作数**（落在 18 行里，全部在追加段）。

##### 对拍：同一套 fixture / harness，`--backend=direct`

口径与 §9f.2 相同：`mkfix2.mjs` 生成裸循环（`fldt y` / `fldt x` / 指令 / `fstpt`，
`/usr/lib/llvm-19/bin/clang -O2 -mstackrealign -nostdlib -static -ffreestanding
-fno-stack-protector`）→ `x64lang --backend=direct <op>.elf -o <op>.wasm` →
`node tests/direct_host.mjs <op>.wasm --expect-exit 0 --save-out <op>.got.txt`（四条全部
退出 0）→ `node tools/x64lang/x87-golden.mjs check --vectors <op>.vec.json --got <op>.got.txt`。

| 指令 | 行数 | wasm | 失配 |
|---|---:|---:|---:|
| `f2xm1` | 200 | 113,375 B | **0** |
| `fyl2x` | 200 | 115,683 B | **0** |
| `fyl2xp1` | 276 | 117,203 B | **1** |
| `fpatan` | 200 | 115,683 B | **0** |

`fyl2xp1` 按段：base **200/0**、small **16/0**、mid **12/0**、huge **14/0**、near-1 **4/0**、
singular **10/1**、non-finite **20/0**；按值域再加两条：`|x| ≥ 2^854` **21 行 0 失配**、
`|x| ≥ 2^917` **16 行 0 失配**。**§9f.3 那条"payload 段只能靠自建边角集举证"的欠账到此
结清**——`2^1024`/`2^2048`/`2^16383`/最大有限数、溢出到 ±∞、次正规结果、`x` 在
`(−1, 0)` 与 `±0` 且 `y` 非有限，全部逐行对上。

##### 唯一失配已修：`x = −1` 的符号位（`d3-s4b2-fyl2xp1-singular.patch`）

行 847（`fyl2xp1` 的第 247 行）：`x = 0xbfff8000000000000000`（−1）、
`y = 0xc0008000000000000000`（−2）。

| | 值 |
|---|---|
| 期望（`y·log2(1+x) = (−2)·(−∞)`） | `0x7fff8000000000000000`（+∞） |
| 修前实得 | `0xffff8000000000000000`（−∞） |
| 修后实得 | `0x7fff8000000000000000`（+∞），与期望逐位相同 |

**根因**（`xb_fyl2xp1` 的 `x == −1` 支，`src/x64/wasm/lower.c6`）：符号算的本来就是
`1 ^ YSG`，但结果落在 `XT_T4` 里、又把 `XT_T4` 当 `sign` 交给 `xl_ret_inf`；而
`xl_ret_inf` 自己拿 `XT_T4` 装指数词（`xw_k(0x7fff); xw_s(XT_T4)`），所以 `xl_store_ret`
读到的 `sign` 已经是 `0x7fff`：`0x7fff << 15 = 0x3fff8000`、`| 0x7fff = 0x3fffffff`，
写到 `[dst+8]` 的指数词恒为 `0xffff`——符号位恒 1，于是这一支对任何有限 `y` 都给 −∞，
只对 `y > 0` 恰好"对"（上一个切片量到的"六个 `y` 全给 −∞"就是这个原因，`1 ^ YSG`
并没有失效，是它的结果被覆盖了）。

**修法一处**：符号改走 `XT_T5`（`xl_ret_inf` 不碰的本地槽），同一句 `1 ^ YSG`、同一个
`xl_ret_inf(sign, ZE)`、同样的 `#Z` 情况位。这一支本来就不进 `XF_ROUND`，所以没有第二条
舍入路径、控制字/异常纪律（`XM_CW` 的读与 `XF_ROUND` 的 `XM_CW` 写）一个字没动；注释里
把"`xl_ret_inf` 用 `XT_T4` 装指数词"这个坑写下来了，免得下次改这一支又踩回去。

| 验收（同一台机、同一套 fixture、`--backend=direct --soft-mmu`） | 修前 | 修后 |
|---|---|---|
| 语料行 847（`x = −1, y = −2`） | `0xffff8000000000000000`（失配） | **`0x7fff8000000000000000`** |
| `fyl2xp1` 语料 276 行 | **275/1** | **276/0** |
| `x = −1` 的 `y` 边角 6 行（`+1/+2/−1/−2/+0/−0`） | 4/6（`y < 0` 两行给 −∞） | **6/6**：`y > 0` → `0xffff8…`、`y < 0` → `0x7fff8…`、`y = ±0` → `0xffffc000000000000000`（indefinite，#IA） |
| `x` 在 −1 两侧的 22 行边角集（`−1`、`−(1−2^-64)`、`−(1+2^-63)`、`−1.5`、`−2`、`−0.75`、`−0.5` × `y = ±1/±2/±0`） | 20/2 | **22/0**（`−(1−2^-64)` 走 `1+x = 2^-64` 的精确支：`y = 1/−1/2/−2` → `−64/+64/−128/+128`；`x < −1` 三组一律 indefinite） |
| 同一 fixture 的 wasm | 119,483 B / 114,403 B | 逐字节同尺寸（只换本地槽号，不多发一条指令） |
| 静态产物 | 42,202,113 B / `7a6530ed…` | **不动**（`objdump -d /tmp/bb/busybox` 里 `fyl2xp1` 出现 **0** 次，`wl_xt_helpers` 根本不发这一支） |
| 其它三条语料 | `f2xm1` 200/0、`fyl2x` 200/0、`fpatan` 200/0 | **同值**；`fyl2x` 的 35 行边角集（含 `x = ±0`、`x < 0`）仍 **35/0** |
| 精确组 | `frndint` 200/0 | **不变**；`fsqrt`/`fscale`/`fprem`/`fprem1` 在这条二十一张链上仍是 `x87 unsupported`（`d3-s4a2-exact` 不在链里），叠上它之后四条 **200/0**；`fxtract`（`d9 f4`）/`fdecstp`（`d9 f6`）/`fincstp`（`d9 f7`）依旧拒绝 |
| 单测 | — | `module` 186/0、`lower` 4/0、`blocks` 13/0、`encode` 4/0、`flags` 9/0、`alu` 23/0、`lift` 512/0、`link` 52/0、`decode` 129/0、`elf` 20/0 |
| 405 applet 逐字节 | — | **405/405，mismatched 0**（`--all-applets --backend direct --jobs 8`） |
| 补丁本身 | — | 干净副本 51efc9f + 二十一张链 → 本补丁 `patch -p1` **零 offset、零 `.rej`**，`diff -r src` 与施工树相同；叠上 `d3-s4a2-exact` + `d3-s5g-cmov-width` 之后再贴仍然干净（offset 109 行），重建后上面每一行数字不变，静态产物仍是 42,203,967 B / `45e9b643…`（S5g 的值） |

**连带复核**（同一个会话，判据都是 `y·log2(v)` 与 SDM，不是本机 x87——它对
`x = −1` 把操作数原样留在栈顶，见 §9f.3 第 (2) 条）：

- `xl_ret_inf` 的另外两个调用点一直是好的：`xb_fyl2x` 的 `x = +0` 支传 `XT_T3`、
  `xb_fyl2xp1` 的 `x = +inf` 支传 `XA_YSG`（都是 `xl_ret_inf` 不写的槽）。
- 同补丁里**同构的** `fyl2x` `x == 0` 支因此一直对：`x = +0, y = −2` → `0x7fff8…`、
  `x = +0, y = +2` → `0xffff8…`、`x = ±0, y = ±0` → indefinite、`x < 0`（含 `−0.5`/`−1`/
  `−2`/`−inf`）→ indefinite——35 行边角集 35/0。
- `xb_f2xm1` 自己的边界没有被这次改动波及：`x = ±0` 给保号零、`x = −1` 给 `−0.5`、
  语料 200/0 不变。

**同一次会话里量到、但本切片按边界不修的两处**（都**不在**已提交语料里：`f2xm1` 的
200 行 `|x| ≤ 1`；改它们要动 `xb_f2xm1` 自己的分支或算术）：

| 缺陷（`/tmp/fyx/f2x`，18 行，期望值全是精确值并经本机 x87 复核） | 实测 |
|---|---|
| `xb_f2xm1` 的 `±inf` 支把指数常量选反了 | `xw_selkk(m, XT_T1, XT_SIGN, 0x7fff, 16383)` 两个常量该对调：`x = +inf` → `0x3fff8000000000000000`（1.0，按它自己的注释应是 +∞）、`x = −inf` → `0xffff8000000000000000`（−∞，应是 −1 `0xbfff8000000000000000`） |
| `xb_f2xm1` 在 `\|x\| > 1`（ISA 域外）持续偏 | `x = 10` → `0x4008ffbffff355c6f4da`（期望 `0x4008ffc0000000000000`，相对误差 −3.0e-9）、`x = 60` → `0x4033ab34ad1b1bcbb0cb`（期望 `0x403afffffffffffffff0`，连量级都不对）；本机 x87 这几行给的是精确值 |

> §9f.2 与 §9f.3 里那两行"唯一失配…未改 `lower.c6`"写的是本片当时的状态，按当时口径
> 保留；语料保留"正确的 +∞"就是为了让这条缺陷有回归可钉——现在钉住了。

##### 附带修的两处语料自身问题

1. 生成器里两个手写 `{hex, rat}` 中间量（`0xdeadbeefcafebabe·2^300`、`1.5·2^500`）改成
   构造式 `mkVal(sign, p, M)`（`value = M·2^p` 由构造保证一致）：第一版把 `1.5·2^500` 的
   指数字段写成 `E = 16446+500`，比 `rat` 大了 63 个 binade，被 `check-x87-golden.mjs` 的
   独立 BigInt 参考一眼扫出（`2269814212194729983.811 ULP`）。
2. `check-x87-golden.mjs` 相应升级：`ROWS 800 → 876`、每指令 `200/200/276/200`、非有限输入
   **只允许**出现在追加段（20 个操作数，`foreign = 0`）、policy 钉 `∞ 17 / NaN 18 /
   indefinite 12 / −0 9 / 次正规 19`，并把"定义固定"的 **38 行**（`x = −1`、`x < −1`、
   `0·∞`、NaN/∞ 操作数）用新加的 `fyl2xp1Defined()` 逐位核，其余 838 行仍走原来的 BigInt
   级数参考（876 行 worst **0.498 ULP**、越界 **0**）；正/负两腿的 `N=800` 断言跟着改成
   `N=876`。

### 9f.5 setjmp 续点（`d3-s5f2-setjmp-continuation`，S5f2）

补丁是 `tools/x64lang/patches/d3-s5f2-setjmp-continuation.patch`，接在 `d3-s5f-value-names`
之后（本链第 26 片，零 offset、零 fuzz，6 个文件）：`src/x64/lift/scan.c6`（+90，
`lf_setjmp_slot`）、`src/x64/wasm/blocks.c6`（+4，间接调用之后的续点守卫）、`tests/run.sh`
（`M2 L16`，+120）、`tests/fixtures/s5f2/`（新增三个 fixture，+56/+48/+45）。
`module.c6`、`lower.c6`、web 适配器、goal 闸与任何既有补丁都没碰。

#### 墙在哪

S5f 的续点规则（第 25 片）从两条路认出了 setjmp：带 `FX_FUNC` 符号的 `call rel32`，或者
被调用体的 jmp_buf 形状。动态链接的程序两条都不用——它调 **GOT 槽**：

```
busybox ash 0x47ed3:   ff 15 8f d5 07 00   call *0x7d58f(%rip)     # c5468 <setjmp>
对应的行:              R_X86_64_GLOB_DAT   setjmp -> libc+0x5dc13
续点:                  0x47ed9 (musl `_longjmp` 的 `jmp *0x38(%rdi)` 把 %rip 送回这里)
```

所以那是 `M_CALL_IND`，两条旧路都不匹配，`0x47ed9` 既不是 leader 也不是 `named` 块：
`--lift-all` 跑 `sh -c 'echo hi'` 会先打出 `hi\n`，然后在 `0x10047ed9` 撞 `reason 4`。

#### 规则：五步，全部是计划里已有的记录

`lf_setjmp_slot`（`scan.c6`）：

1. 操作数必须是 **RIP 相对、8 字节、无 base 无 index** 的内存槽 —— 正是
   `call *foo@GOTPCREL(%rip)` 的形状；`call *%rax`/`call *(%rax)`/`call *(%rax,%rcx,8)`
   一个静态槽都不命名；
2. 槽的地址落在一个 `JUMP_SLOT`/`GLOB_DAT` 行上（`lf_plt_reloc`，与 PLT 走查同一条规则）；
   `IRELATIVE` 槽的值是 guest 解析器的运行期答案，拒绝；
3. 行的动态符号要是**定义**：`UNDEF` 的先过 `x64.link.find_global` 在全局作用域里找
   （busybox 的 `.dynsym` 里 `setjmp` 就是 `UND`，定义在 libc），找到且 `STT_FUNC` 才算；
4. `reloc_value` 说 `RK_DATA`/宽度 8，且 `value == view.addr`：GLOB_DAT 与 JUMP_SLOT 存的
   就是 `S`，`S+A` 混不进来；符号还得是**已定义**的 `STT_FUNC`；
5. 那个地址上的函数写出 jmp_buf 布局（`lf_setjmp_impl`，`discover.c6`）。

五步全过，续点才被标成 leader —— 与直接调用那条路**同一个结论**，只是换了入口。

真对上的计数（`X64DBG_SJ` 插桩、默认走查、`sh -c 'echo hi'`）：8 字节内存操作数的间接调用
6,902 次；79 次因带 base 或 index 被拒；RIP 相对槽 6,823；17 次因无行（或 `IRELATIVE`）
被拒；拿到行的 6,806；2 次因符号不是函数被拒；`reloc_value` 全部成功；形状拒掉 6,772；
**命名 32 个**，落在两个定义上——libc+0x5dc13（musl `__setjmp`）19 个调用点、libc+0x5dbee
（musl `_longjmp`）13 个。后者是形状走查**已经写进注释**的那类假阳（`_longjmp` 的体一路
落到 `__setjmp` 的存寄存器序列里），而 `_longjmp` 的调用点永不返回，所以那 13 行是死行、
不是错行。

#### 下半个补丁：间接调用之后的守卫

只命名块不够：`wb_pending_guard`（`blocks.c6`）过去只跟在 `WM_CALL` 后面，而 longjmp 那一帧
（ash 自己的帧）正是用 `call *longjmp@GOTPCREL(%rip)` 出去的——它不跑守卫，就会继续执行被
展开的续点。加上 `WM_CALL_IND` 后：真对打出 `hi`、exit 0。没有它：真对打出 `hi`，然后死在
musl mallocng 的断言上（`reason 5`，`0x11045a93`），fixture 则是 `reason 4`。

#### 数字（同一 argv，`busybox,sh,-c,'echo hi'`，`--soft-mmu`）

| 路径 | 之前 | 之后 |
|---|---|---|
| 默认 | `bytes 32,739,621`、`0x10046d9d` reason 4 | `bytes 33,067,271`、**同一个 trap** |
| `--lift-all` | `bytes 33,021,639`、`0x10047ed9` reason 4 | `bytes 33,377,190`、exit 0、`hi\n`、与原生逐字节相同 |

默认路径的墙没动，它也不该动：`0x46d9d` 的 `call *%rax` 前面有两条路径各自 `lea` 常量
（`0x46be7`/`0x4b080`），值落在 **%rax**——非 ABI 参数寄存器，S5f 的值命名明确不跟这一类。

可达性一位不动：`reachable=4159 plan=4192 direct_functions=4159 instructions=229,803`
前后相同，`unsupported_insns=0` 前后相同；动的是 20 个新 leader、10 个多出来的 dispatcher
体（`blocks 58,910 → 58,930`、`dispatcher 1,042 → 1,052`、`structured 3,117 → 3,107`）。
**这一片只命名块，不加体**——这是它与 S5f 的分界。

体积的代价就是那个守卫：默认 +327,650 B（+1.0%），`--lift-all` +355,551 B。静态单模块产物
因此**不再逐字节相同**：`42,203,967 → 42,215,441` B（sha `45e9b643… → 43f6c48a…`，+11,474 B），
因为单模块程序照样有内部重入点、照样要在间接调用点跑守卫；它的行为一个字没变——`--list`
仍是 `2,777` B、`sh -c 'echo hi'` 仍是 exit 0 + `hi`。动态那一对的两个钉值同理
（`echo hello 32,739,610 → 33,067,260`，输出 6 B 不变；`--list 32,739,598 → 33,067,248`，
输出 2,031 B 不变）。405 applet 逐字节 `405/405`、`mismatched 0`；十项单测不动
（`wasm/module 186`、`lift 512`、`link 52`、`decode 129`、`elf 20`、`blocks 13`、
`lower 4`、`encode 4`、`flags 9`、`alu 23`，全 0 failure）。

#### fixture（`tests/fixtures/s5f2/`，`M2 L16`）

`sv_lib.c` 用汇编写死 jmp_buf 形状（六个 callee-saved 寄存器 + `lea 0x8(%rsp)` +
`mov (%rsp)`，`+0x30`/`+0x38`；longjmp 则是 `jmp *0x38(%rdi)`），因为**形状就是 fixture**——
让 C 编译器自己选溢出集合，fixture 迟早不再测它存在的规则。正腿 `sv_main` 用
`call *sv_setjmp@GOTPCREL(%rip)` 出去，续点是间接调用之后的第一条指令：exit 42，
`blocks=9 dispatcher=2`；负腿 `sv_main_reg` 先把槽读进 `%rax` 再 `call *%rax`——同一个函数、
同一个续点、没有静态名——必须仍是 `reason 4` 的 trap，`blocks=8 dispatcher=1`。两腿的
`direct_functions=` 都是 4，钉住"这一片不加体"。

#### 剩下的

- 默认路径的墙 `0x10046d9d` 仍在（见上），它属于值命名家族的非参数寄存器形态，在
  `module.c6` 的值走查里，不在本片的边界内。
- `_longjmp` 那 13 个死续点行是形状走查的已知假阳；要收掉得在 `lf_setjmp_shape` 见到
  间接跳转就停，那是 `discover.c6` 的既有行为，本片不动它（少发几十字节，但会改掉直接
  调用那条路的历史输出）。
- 守卫是"每个间接调用点一次 `global.get` 检查"，静态 +11,474 B 就是这么来的；要压它得让
  检查只在"该体真的可能被展开"时发射，那需要 `module.c6` 把 `nmod`/命名信息交给
  `WLower`，属于下一片的事。

### 9f.6 IRELATIVE/IFUNC 在 direct 后端（`d3-s6-ifunc-irelative`，S6）

补丁是 `tools/x64lang/patches/d3-s6-ifunc-irelative.patch`，接在
`d3-s5f2-setjmp-continuation` 之后（本链第 27 片，零 offset、零 fuzz，10 个文件）：
`src/x64/lift/driver.c6`（+39，计划里的 IFUNC 行 `PlanIfunc`）、
`src/x64/lift/initfini.c6`（+71 −7，解析器候选表 `lf_ifunc_cand_add`）、
`src/x64/lift/relocs.c6`（+60 −16，IRELATIVE 行不再是拒绝）、
`src/x64/lift/dispatch.c6`（+13 −2，释放计划行）、
`src/main.c6`（+44，plan → `WLoad` 的拷贝）、
`src/x64/wasm/module.c6`（+232 −19，wrapper 里跑解析器 + 可达性播种）、
`src/x64/wasm/lower.c6`（+73 −8，穿过 `.plt` 桩的调用）、
`src/x64/wasm/blocks.c6`（+13，穿过桩的尾跳）、
`tests/fixtures/ifunc.c`（+13，`IFUNC_MODE=4`）、
`tests/run.sh`（`M2 L17`，+95）。web 适配器、goal 闸与既有补丁都没碰。

#### 墙在哪

```
x64lang: /home/winger/.local/bin/uya-agent: uya-agent: R_X86_64_IRELATIVE at
  0x0000000000aac0b0 (resolver at 0x00000000008be180): the direct backend
  runs no IFUNC resolver, so the slot has no value yet (the IR chain fills it
  from @x64_apply_ifuncs)
```

`R_X86_64_IRELATIVE`（类型 37）的行不命名值：`r_offset` 是 GOT 槽，`r_addend` 是
**解析器地址**，槽里该放什么只有跑完那个 guest 函数才知道。uya-agent 里有 23 行，全在
`.rela.plt` 的 `0xaac000`–`0xaac0b0`：glibc 的 `strcpy`/`strcspn`/`strcasecmp_l` 家族，
每一族背后是 AVX2/EVEX/SSE2 几个实现，解析器（`8be180 strcpy_ifunc` 113 B、
`8be200 strcspn_ifunc` 26 B）的体就是 `test`/`lea`/`cmove`/`ret`。

IR 链早就答了这张表：`@x64_apply_ifuncs`（`x64/lift/relocs.c6`）在
`@x64_apply_relocs` 之后、入口之前，用 `@__x64_call` 逐个调解析器，把 `%rax` 存回槽。
direct 后端（产品路径，也是唯一不需要 LLVM 的那条）没有对应物，所以整个构建停在第一行。

#### 规则：三段，与 IR 链同形

1. **计划带行**。`lf_collect_ifuncs` 本来就把 slot/resolver/所属模块记进 `Ifunc` 行
   （IR 侧的 dispatcher 要用）；这些行现在也跨过 lifter/backend 边界，成为
   `WLoad.ifuncs`——与 `WReloc`/`WCopy`/`WPlt` 同一种普通数组，wasm 那侧不认识任何
   lifter 类型。`lf_ifunc_candidates` 同时把解析器体里能返回的地址记成一条扁平候选表
   （`WLoad.cands`），那是"解析出来的目标要有体可落"的来源。
2. **wrapper 跑它们**。`wm_body_ifuncs`（`module.c6`）在 loader 该跑的位置发射：在
   `wm_body_load_time`（重定位行）之后、`call <entry>` 之前，与 IR 链的
   `@x64_apply_relocs → @x64_apply_ifuncs → 入口` 同序。每行一次 guest 调用——就是
   解析器自己的 wasm 体——跑在**清零的暂存状态**上：rsp 指向初始栈顶（解析器可以 push、
   可以建帧，它的 `ret` 正好把那 8 字节弹回去，所以每次调用前重设），`WG_EXPECT=0`
   让它的序言按宿主帧处理、`ret` 正常返回，`WG_PENDING`/`WG_DF` 先清零，免得前一个解析器
   的残留把下一个从内部块起跑。返回值 `%rax`（SysV，也就是溢出状态块第一个字）经
   `wm_slot_host` 写进槽——和重定位行用同一个 guest→linear 映射。解析器若被计划
   `skip`，是**具名拒绝**（"the IFUNC resolver at 0x… has no body in this build"），
   不是猜一个地址。
3. **`.plt` 桩不再是拒绝**。槽是 IRELATIVE 的桩过去在 `wl_branch_slot`（kind 1）报
   "whose value only the guest resolver produces"。现在 `call <stub>` 先用 `wl_load`
   把槽读出来，再按值分派，走的正是 `call *%r/m` 那条路（`wl_call_ifunc` →
   `wl_call_via_tmp2` → `wl_slot_of_target` → `call_indirect`，同一套调用帧、同一个
   表、同一条 reason-4 守卫），尾跳 `jmp <stub>`（uya-agent 的 `__memcpy_chk` 形状）
   走 `wl_dispatch_miss` 的同一落地。被调方分不出这三种转移。

#### 值决定，候选只是提示

解析器返回什么，槽里就是什么：没有任何"lift 期就把答案写死"的路径，也没有按名字特判
libc 的 memcpy 家族、更没有按地址匹配。一个没有 body 拥有的地址仍然落回 reason-4 的
trap——这正是 IR dispatcher 对同一个值的回答。候选表只影响**哪些体存在**：某个候选这个
模块根本 lift 不了（模型 CPU 不上报 AVX2 时解析器的 CPUID 分支永远不会选中的 AVX2 实现），
就以"提示"身份丢掉（`WFnState.hint`），那次调用保持 trap；而同一地址若被真实代码命名，
依旧是硬拒绝。

#### 数字（全部 `--backend=direct`）

| 腿 | 之前 | 之后 |
|---|---|---|
| `ifunc`（`IFUNC_MODE=1`） | lift 拒绝（`plts=1` 的 kind 1） | `6,848` B、exit 0、`1` |
| `ifunc2`（`IFUNC_MODE=2`） | 同上 | `6,848` B、exit 0、`2` |
| `ifunc_tail`（尾跳桩） | 同上 | `8,072` B、exit 0、`1` |
| `ifunc_data`（模式 4，返回 `.data` 地址） | — | `5,020` B、`reason 4` trap（exit 132） |
| `ifunc_skip`（模式 3，返回 VEX 实现） | — | `6,999` B、`reason 4` trap（exit 132） |

`ifunc` 与 `ifunc2` 是同一个程序、同一个槽、同一个解析器体，只有 `pick()` 走的分支不同：
`1` 和 `2` 同时成立，槽就不可能是 lift 期常量。`*_oracle` 那对（在 C 里自己走
`.rela.plt`）打出的字节与之逐字节相同。

真实对（alpine:3.22 的 busybox + `libc.musl-x86_64.so.1`，`--lift-all`）**逐字节不变**：
`echo hello` 6 B、`--list` 2,031 B、`sh -c 'echo hi'` `hi\n`，三条都 exit 0，
`bytes=33,377,167`/`plts=7` 与第 26 片相同——那一对里没有 IRELATIVE 行，`wm_body_ifuncs`
一个字节都不发。

静态单模块产物**不动**：`/tmp/bb_static --argv busybox,--list --soft-mmu` 仍是
`42,215,441` B、sha `43f6c48a…`（静态 busybox 里 IRELATIVE 0 行；没有 IFUNC 行的构建在
`wm_body_ifuncs` 的第一句就返回，`wl_call_via_tmp2` 的重构也是同字节）。405 applet 语料
`405/405`、`mismatched 0`（24.7 s，jobs=8）；十项单测不动（`wasm/module 186`、`lift 512`、
`decode 129`、`link 52`、`elf 20`、`blocks 13`、`lower 4`、`encode 4`、`flags 9`、`alu 23`，
全 0 failure）。

**uya-agent 本身还没 lift 过**：IRELATIVE 那道拒绝消失了，下一个具名拒绝是
`unsupported opcode at 0x000000000089899d [c5]`——同一次 IFUNC 走查带进来的 VEX 体
（`jrcxz` 那个候选则按"提示"丢掉了）。那是解码器的缺口（VEX/`jrcxz`），不是本片的边界，
所以判据 2 的 `--version` boot 也没有到达。

#### fixture（`M2 L17`）

正腿 `ifunc`/`ifunc2`/`ifunc_tail`（上面三行），负腿两条，都用 `tests/run.sh` 里现成的
`build_fixture`：`ifunc_data` 是 `IFUNC_MODE=4`，解析器返回 `&ifunc_mode`（一个合法但
不是代码的 IRELATIVE 答案），`ifunc_skip` 是既有的 VEX 候选腿。两条都必须
`unsupported_insns=0` 地 lift 成功（拒绝发生在运行期，和 IR 链一致），然后那次经由槽的
调用是 reason-4 的 trap。`plts=1` 钉住桩已经被计划认领，`bytes` 钉住体没有被猜出来。

#### 剩下的

- **函数指针持有桩地址**仍是 reason-4 的 trap（`tests/fixtures/ifunc_ptr.c` 的
  `call *fnptr`，direct 侧在 `0x40104a` 报 reason 4）。IR 链靠 `PltAlias` 合成一个
  "读槽再尾跳"的 thunk 覆盖它；direct 侧要让桩地址成为表里的一员，就得给每个 IRELATIVE
  桩合成一个体，那是下一片的事（glibc 的 `__add_to_environ` 就是这种形状）。
- uya-agent 的下两道墙都是解码器：`c5`（VEX）与 `e3`（`jrcxz`），落在
  glibc 的 AVX2 字符串实现里，属于 `decode.c6` 的可 lift 指令集合。
- 解析器跑在初始栈顶的暂存状态上，所以它若真的用栈（目前 glibc 的 ifunc 解析器都是
  纯 `test`/`lea`/`cmove`/`ret`），用掉的是程序自己的初始栈；要隔离得给 wrapper 一段
  独立的解析器栈，与"每个独立调用帧"是同一件事，留给需要它的那片。

### 9f.7 VEX 前缀与 `jrcxz` 在 direct 后端（`d3-s6a-vex-jrcxz`，S6a）

补丁是 `tools/x64lang/patches/d3-s6a-vex-jrcxz.patch`，接在
`d3-s6b-unbounded-modules` 之后（本链第 29 片，零 offset、零 fuzz，10 个文件、2 个新增）：
`src/x64/decode/vex.c6`（新增 +388，VEX 前缀解析、认领表、具名拒绝）、
`src/x64/decode.c6`（+36 −1，`Insn.vex`/`vex_l`/`vsrc`）、
`src/x64/decode/sse.c6`（+41 −1，`c4`/`c5` 入口与 `0x62` 的具名 EVEX 拒绝）、
`src/x64/decode/tests.c6`（+227 −1，10 条 VEX 单测）、
`src/x64/lower/sse.c6`（+43 −6，`sse_first()`）、
`src/x64/wasm/module.c6`（+49 −1，可达性走查尊重计划里的 skip、`WInsn` 带 `vex`/`vsrc`）、
`src/x64/wasm/lower.c6`（+101 −11，`WSkip` 表、`WM_JRCXZ`、`wl_cond_rcx()`、`wl_sse_first()`）、
`src/x64/wasm/blocks.c6`（+58 −11，jrcxz 的条件块模型、跳到被跳过目标的 trap）、
`tests/fixtures/vex128.c`（新增 +258）、`tests/run.sh`（+12 −1）。web 适配器、goal 闸与既有
补丁都没碰。

名字里的 `s6a` 是它起手时的编号：这一片是照着 27 片树（`d3-s6-ifunc-irelative` 之后）写的，
施工期间 `d3-s6b` 落库，按 §1 的"追加在末尾"规则它现在排在 S6b 之后。两种顺序合出来的树
逐字节相同，补丁本体的上下文是 S6b 之后的那版。

#### 墙在哪

§9f.6 收尾时留下的两行是解码器的缺口，不是 IFUNC 的边界：

```
x64lang: /home/winger/.local/bin/uya-agent: unsupported opcode at
  0x000000000089899d [c5] in __memcmp_avx2_movbe
```

`c5` 是两字节 VEX。紧接着（把 `c5` 认下来之后）是 `0x8964d5` 的 `e3 a9`
（`jrcxz`），然后是 `__mempcpy_avx_unaligned` 里一句跳进被跳过函数中间的
`jmp 0x898993`，最后停在

```
x64lang: /home/winger/.local/bin/uya-agent: 0x000000000089b62b [0f ae f8] sfence
  unsupported by the direct backend
```

`sfence` 不是解码缺口（`0f ae f8` 早就解码），是 direct 后端没有 `M_SFENCE` 的体——
真正的下一片。

#### VEX 的编码事实（都写进 `vex.c6` 的头注释）

- `c5` 两字节：`[R̄ vvvv L pp]`，map 固定 0F，没有 X/B 扩展，所以只能通过 `R` 命名
  xmm8–15。
- `c4` 三字节：`[R̄ X̄ B̄ mmmmm] [W vvvv L pp]`，`mmmmm` 1=0F、2=0F38、3=0F3A。
- `R̄`/`X̄`/`B̄`/`vvvv` 全是**反码**：`R̄=1` 表示不扩展（`R` 位恰好与 REX 的 `R` 相反）。
  `vvvv` 存的是解码后的寄存器号，所以"这条形没有第三源"在编码里写成 `vvvv=1111b`，
  解码出来就是 xmm0——两者不可区分，硬件因此规定非 1111b 即 #UD。这一条在结构体字段
  上写了注释，也是单测里专门钉的一组（`c5 f9 6f` 与 `c5 fc 77`）。
- `pp` 是强制前缀位（0 无、1 `66`、2 `F3`、3 `F2`），交给 `sse_form` 时按字节前缀同形
  传入，`Insn.rep` 随后清零——不然每个 VEX 形都会被后来的消费者当成字符串形。
- VEX 之前的 `66`/`F2`/`F3`/`F0`/REX 是 #UD（`PREFIX` 错误）；`0x67` 与 FS/GS 覆盖合法，
  照旧走前缀机。`0x62`（EVEX）是具名拒绝，不是"另一个 VEX"。

#### 认领表：只认语料里出现的、且这条链本来就会 lower 的形

uya-agent 1,148,438 条指令里 **VEX 4,246 条、EVEX 1,637 条**（`objdump -d` 全量清点，
按 map/pp/W/L/opcode 分组）。map/L 分布：map 1 L=0 1,242 / L=1 2,879；map 2 L=0 97 /
L=1 28；map 3 0。

认领的全部是 L=0 形，语料里实际出现 **935 条**（占 1,339 条 L=0 的 69.9%、占 VEX 的
22.0%）：

| map | pp | opcode | 助记符 | 语料 L=0 条数 |
|---|---|---|---|---|
| 1 | 66 | 6e / 7e | `vmovd`（XMM ↔ GPR/m32） | 65 / 13 |
| 1 | 66 | 6f / 7f | `vmovdqa` | 10 / 62 |
| 1 | 66 | d6 | `vmovq`（m64 ← XMM） | 10 |
| 1 | 66 | d7 | `vpmovmskb` | 24 |
| 1 | 66 | e7 | `vmovntdq` | 0（语料只有 L=1 的 56 条） |
| 1 | 66 | 64 / 74 / 76 | `vpcmpgtb` / `vpcmpeqb` / `vpcmpeqd` | 48 / 120 / 0（76 只有 L=1 的 85 条） |
| 1 | 66 | da / db / df / eb / ef | `vpminub` / `vpand` / `vpandn` / `vpor` / `vpxor` | 0 / 0 / 96 / 0 / 27（da 100、db 66、eb 44 都只有 L=1） |
| 1 | 66 | fc | `vpaddb` | 96 |
| 1 | F3 | 6f / 7e / 7f | `vmovdqu` / `vmovq`（XMM ← GPR/m64） / `vmovdqu` | 52 / 48 / 26 |
| 1 | — | 77 | `vzeroupper`（L=0） | 237 |
| 2 | 66 | 00 | `vpshufb` | 1 |

"语料里 0 条"的四个形（`vmovntdq`、`vpcmpeqd`、`vpminub`、`vpand`、`vpor`）照样认领，
理由和"不认领没有语料的形"不矛盾：它们与同 map/pp 下已认领的形**走同一段
`sse_form`、同一个 `SseOp`**，认领它们不需要新代码；而 `movups`/`movaps`（map 1 的
10/11/28/29）虽然也能复用，却不在语料里、也不在 broken 的测试面里，所以不认领——
认领一个这条链测不到的编码只是给自己加一条没走过的路。`vzeroall`（L=1 的 `0f 77`）是
**具名拒绝**：模型没有 256 位存储，把它写成 `vzeroupper` 就是把一条指令静默降级。

拒绝的族（全部按名字拒绝，绝不猜；按 L=0/L=1 分开数，合计 4,246 − 935 = 3,311）：

| 族 | 理由 | 语料条数 |
|---|---|---|
| 任意 `L=1`（256 位） | 模型每个 XMM 只有 `[16 x i128]`，没有 YMM 的存储，也没有 `vpOP ymm` 的语义 | 2,907 |
| mask 寄存器（`kmov*` 261+19、`kortest*` 21+5、`ktestd` 2） | 没有 k 寄存器文件 | 308（L=0 部分） |
| BMI（`blsmsk`/`blsr`/`bzhi`/`shlx`/`sarx`/`shrx`） | VEX 编码但不是 SSE 形，direct 后端没有这些体的语义 | 92 |
| 广播（`vpbroadcastb`/`vpbroadcastd`） | 同上 | 4 |
| map 3（0F3A）、保留 map、其余未认领的 (map, pp, opcode) | 没有语料、也没有 lower 路径 | 0（map 3 全语料 0 条） |
| `0x62`（EVEX） | 完全不同的前缀（`R'X'B'R vvvv aaa z L'L b V' aaa`），1,637 条 | 1,637 |

（mask/BMI/广播的条数是 L=0 部分；它们在 L=1 下的站点已经算进上面那 2,907 行，两条
拒绝理由不会重复计数。）

#### 三操作数：`vvvv` 是第一源，不是目的

legacy 形 `pxor %xmm1,%xmm0` 读目的寄存器；VEX 形 `vpxor %xmm1,%xmm2,%xmm0` 的第一源
是 `vvvv`（这里是 xmm2），目的只在最后写。`dst == r/m` 时这两种读法给出不同答案
（`xmm2^xmm1` vs `xmm1^xmm1=0`），所以口径写在两个后端的同一处：

- IR 链：`src/x64/lower/sse.c6` 的 `sse_first(Lifter*, Insn*)`，替换五处
  `load_xmm(ins->dst.reg)`（`sse_lane_bin`/`sse_lane_cmp`/`sse_lane_minmax` 与 bitwise
  的 PXOR/PAND/POR/PANDN）；
- direct 后端：`src/x64/wasm/lower.c6` 的 `wl_sse_first()`，走 `WInsn.vex`/`.vsrc`，
  覆盖 `wl_packed_bin`/`wl_packed_shuffle`/`wl_park_vectors` 与 PANDN/ANDNPS/SHUFPD/
  SHUFPS/PSHUFB/PSLLDQ 的首源读取。没有 VEX 前缀时它就是原来那次 `wl_xmm_get(dst.reg)`
  ——一行不多、一行不少。

`emit_sse` 另加一条硬错误：`vex && vex_l` 一律 CFG 拒绝（不到这里就已经被解码器拒了，
这条是防止将来有人放宽解码器而忘了状态模型）。

#### `e3`：`jrcxz`/`jecxz` 的命名规则

`e3 rel8` 的寄存器由**地址长度**前缀选：默认 `rcx`，`0x67` 时是 `ecx`（零扩展读，
所以 `rcx = 0x1_0000_0000` 时 `jecxz` **跳**、`jrcxz` **不跳**）。条件既不是标志也不是
比较：它只读那个计数器，**不读也不写任何标志**——因此不能复用 `Jcc` 的条件求值
（那会把 ZF 之类写出来）。

`M_JRCXZ` 在 27 片树里已经存在（`decode`/`x87.c6` 的 IR 降级、`fixtures/jcc.c` 都有），
缺的是 direct 后端：`WM_JRCXZ` 是块模型的**条件**块（`wb_cond_flow`），表达式由
`wl_cond_rcx()` 给出——`wl_local(1)`（rcx）在 `0x67` 下先 `wl_mask_top(m,4)`，再与 0
做 `WOP_I64_EQ`，结果进条件槽；不碰 `WG_FLAGS`，也不清 pending flags。目标命名沿用
条件跳转那一套（`wb_cond` 之后的共享落地），不新造目标规则。

一个附带的坑：`--lift-all` 下 `__mempcpy_avx_unaligned` 末尾 `jmp 0x898993` 落在被跳过
的 `__memcpy_avx_unaligned+3` 里。计划已经决定那个函数没有体，所以这条尾跳不是
"目标既不是本函数的块也不是可 lift 的函数"硬错误，而是**运行期 reason-4 的 trap**：
`WSkip` 表（`{addr,size}`，由计划的 skip 行生成）加 `wl_in_skipped()` 前驱查找。
这和 IFUNC 候选的 `hint` 是同一条原则——计划说"这里没有体"，就往 trap 落，不猜。

#### 数字（全部 `--backend=direct --soft-mmu`）

| 项 | 之前（27 片 + S6） | 之后 |
|---|---|---|
| `decode` 单测 | 129 test(s) | **139 test(s)**，0 failure |
| `vex128` fixture（direct） | 不能 lift（`c5`） | **11 条记录全 ok、exit 0**、`unsupported_insns=0`、23,478 B |
| uya-agent `--lift-all` | `unsupported opcode ... 0x89899d [c5]` | `sfence unsupported by the direct backend at 0x89b62b [0f ae f8]` |
| uya-agent `--survey` | `refused=31` | `refused=21`（`sfence=9 xend=1 x87=1 rdtsc=1 xabort=1 tzcnt=1 incssp=1`） |

静态 busybox 产物**四组旗标逐字节不变**（与 27 片树 `/tmp/ch28/build/x64lang` 对照）：
plain 38,923,672 B / `ed80f540…`、`--soft-mmu` 42,215,450 B / `d1f614f7…`、
`--lift-all` 38,992,934 B / `b189a9c4…`、`--lift-all --soft-mmu` 42,291,921 B /
`08bb94bc…`，**四条两边完全一样**。§3 钉的那一行（`42,215,441` B / `43f6c48a…`）带 `--argv
busybox,--list`，照原样跑也复现：新树与 27 片树都是 `42,215,441` B /
`43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`；上表四条是同一镜像
不带 `--argv` 的对照，差 9 B 只说明 argv 进了初始栈，与代码发射无关。

真实对（alpine:3.22 的 busybox + musl，`--lift-all`）：`echo hello` 6 B、`--list`
2,031 B、产物 `33,377,167` B / `ffd99df0…`，与 27 片树的产物**逐字节相同**。
405 applet 语料 `405/405`、`mismatched 0`（25.9 s，jobs=8）。十项单测：`decode 139`、
`lift 512`、`link 52`、`elf 20`、`wasm/module 196`、`wasm/lower 4`、`wasm/blocks 13`、
`wasm/encode 4`、`wasm/flags 9`、`wasm/alu 23`，全 0 failure（`hash` 模块在树里不存在）。

`x87gap` 的两条跳过行一位不动：`gap_unmodelled … x87 FP (unmodelled) at 0x40106a [db e0 …]`
与 `gap_fpmin … VEX2/AVX at 0x40108a [c5 f8 58 c1 …]`，`skipped=2`。后者是 `vaddps`
（map 1、pp=0、opcode 58）——**没被认领**，所以 `--lift-all` 仍然按 CPU 特性跳过它；
认领了的 VEX 形则直接 lift。这条正是"认领表只有语料里出现过的形"的可观测后果。

#### fixture（`M2 L18` 之后追加的 `d6_case vex128`）

`tests/fixtures/vex128.c` 用 `-mavx` 编译，把助记符写在行内汇编里（所以字节是本 fixture
选的，不是 gcc 挑的），11 条记录：`vpxor`（**目的 == r/m、`vvvv` 在别处**，legacy 读法会
得 0）、`vpandn`（`~v1 & r/m`，两个源都不对称）、`vpcmpeqb`+`vpmovmskb`（唯一的非 XMM
目的）、`vpaddb`（逐字节回绕）、`vpshufb`（0F38 三字节 map + `0x80` 清零规则）、
`jrcxz` 两条、`jecxz`（高半非零）、`jrcxz` 高半、以及"`jrcxz` 不碰标志"的两条
（比较 → `jrcxz` → `jne`）。全部记录与 native 运行逐字节相同、exit 0，所以任何一个源的
读法错了都会打印 BAD 并以 1 退出。

#### 剩下的

- **`sfence`**（9 处，`0f ae f8`）与同族的 `lfence`/`mfence`：direct 后端没有 `M_SFENCE`
  的体。单线程 guest 模型里它就是一条 no-op（IR 链的 `fences` fixture 已经这么建模），
  这是下一片最直接的一笔。
- **`L=1`（2,907 条）**要的是状态模型的改动（第二个 i128 或一个 256 位槽），不是解码器；
  在那之前认领任何 `ymm` 形都是错的，所以它们一律具名拒绝。
- mask 寄存器与 BMI 是两条独立的指令族（`k` 文件、`blsmsk`/`bzhi` 那套位语义），语料里
  各 315 / 92 条，值得各开一片。
- `vzeroall` 跟着 `L=1` 一起解禁：它要清的是 ymm 的上半。

### 9f.8 模块/窗口几何随闭包走（`d3-s6b-unbounded-modules`，S6b）

补丁是 `tools/x64lang/patches/d3-s6b-unbounded-modules.patch`，接在
`d3-s6-ifunc-irelative` 之后（本链第 28 片，零 offset、零 fuzz，12 个文件）：
`src/x64/link.c6`（+39 −8，`MODULE_MAX` 16 → 64、`Linker.tls_window`）、
`src/x64/link/deps.c6`（+52 −24，光标按镜像跨度走、TLS 窗口上移）、
`src/x64/link/tls.c6`（+17 −2，`link_tls_window()` 是唯一的窗口基址）、
`src/x64/link/tests.c6`（+55 −10，65 模块的钉子、TLS 上移的用例）、
`src/x64/lift/addr.c6`、`src/x64/lift/relocs.c6`（各 +1 −1，TLS 行/重定位读窗口）、
`src/x64/elf.c6`（+11 −7，`IMAGE_MAX` 16 → 256 MiB、`FILE_MAX` 64 → 256 MiB）、
`src/x64/machine.c6`（+6 −3，`MAX_BLOB` 16 → 256 MiB）、
`src/x64/wasm/module.c6`（+40 −10，`W_WIN_MAX`/`W_WIN_MAX_ROWS`/`W_MAX_MODULES` =
70/70/64，`wm_layout` 的两道几何闸）、
`src/x64/wasm/lower.c6`（+23 −3，`WX_MAX_ROWS` = `WX_MAX_MODULES + WX_MAX_PROC_ROWS + 1`，
`wl_max_rows()` 供 `wm_layout` 对表）、
`src/main.c6`（+22 −3，不再截断：几何漂移或模块溢出都具名拒绝）、
`tests/run.sh`（`M2 L18`，+171）。web 适配器、goal 闸与既有补丁都没碰。

同一片的另一半在 c6os 树里（lifter 树没有 `src/`，补丁不含它们）：
`tools/x64-docker-dynamic.mjs`（`MODULE_LIMIT` 64、`MODULE_BYTES_LIMIT` 256 MiB、
新的 `CLOSURE_BYTES_LIMIT` 2 GiB 与 `ClosureTooLargeError`）、
`tools/x64-docker-dynamic.test.mjs`（26 → 29 个用例）、
`tools/x64-docker-guest.mjs`（`SHARED_TABLE_SLOTS = 4096 × 65`、`SHARED_MEMORY_BYTES` 1 GiB、
闭包字节超预算的 `EDYNAMICPLAN`）、
`tools/x64lang-install.mjs`（同一组几何 + `ETABLEFULL` 的表位检查）、
`web/x64-alpine/web/adapter.mjs`（`DIRECT_WINDOW_ROWS = 70`，取代 `count > 64`）。

#### 墙在哪

两个上限都不是策略，是**几何**：ET_DYN 模块 i 落在 `MODULE_BASE + i*MODULE_SLOT`
（`MODULE_BASE = 0x10000000`、`MODULE_SLOT = 16 MiB`），16 个槽正好是 TLS 窗口
`0x20000000` 之前的 256 MiB；`IMAGE_MAX = 16 MiB` 就是"一个镜像必须塞进一个槽"。
两个数字都诚实，但对真实闭包太小：node 自己的 ELF 就是 55,702,976 B。旧树上的两条：

```
x64lang: --lib: the program is limited to 16 modules (MODULE_MAX)
x64lang: /usr/bin/node: guest image span too large for M2 at 0x000000000354e000
```

#### 改了什么

- **光标按镜像跨度走**（`link_assign_bases`）：`span = page_up(image_size)`，
  `span < MODULE_SLOT` 时取 `MODULE_SLOT`，`base = cursor; cursor += span`。所以
  所有镜像 ≤16 MiB 的闭包（也就是 S6b 之前的每一个程序）落在**和原来逐字节相同的基址**上
  ——静态产物与 alpine 真实对因此一位不动；大镜像只是占更大的跨度，下一个模块跟在它后面，
  而不是被它压住。
- **TLS 窗口跟着上移**：`cursor <= TLS_BASE` 时仍是 `TLS_BASE`（历史值），否则取
  `cursor`，并与 heap/mmap/rt/stack 四个固定窗口做重叠检查（拒绝时打印两个地址和
  "模块镜像结束于 0x…"）。所有读窗口的地方都走**同一个函数** `link_tls_window()`
  （`tls.c6` 的块布局/`link_tls_offset`、`lift/addr.c6` 的 IR 窗口行、
  `lift/relocs.c6` 的 TLS 重定位、`main.c6` 的 direct TLS 行），所以"搬了窗口却有一个
  读者还指着 0x20000000"这件事在结构上不可能发生。
- **四处必须一致的几何**：`x64.link` 的 `MODULE_MAX`（64，模块数组）、
  `x64.wasm.module` 的 `W_MAX_MODULES`（64，模块表）与 `W_WIN_MAX_ROWS`（70，行容量）、
  `x64.wasm.lower` 的 `WX_MAX_ROWS`（70，发射器的行上限）。一致是**构造出来的**：
  `WX_MAX_ROWS` 是同一行里的和（`WX_MAX_MODULES + WX_MAX_PROC_ROWS + 1`），
  `wm_layout` 第一句就比较 `W_WIN_MAX_ROWS != wl_max_rows()`（跨模块在运行期取数，
  改一边就是具名 `SHAPE` 错，不是截断），`main.c6` 在填 `WImage` 之前比较
  `W_MAX_MODULES != MODULE_MAX`，而 `wl_emit_xlate` 保留自己的
  `win_count == 0 || win_count > WX_MAX_ROWS` 检查（发射器那一半仍然拒绝它寻址不了的表）。
- **两处静默截断删掉**：`main.c6` 的拷贝循环原来 `mi < W_MAX_MODULES` 就停（剩下的模块
  无声地不在镜像里），`wm_mod_elf` 原来只查 `mod >= img->nmod` 就索引 `img->mod[mod]`；
  现在前者按名字拒绝、后者加了 `W_MAX_MODULES` 的边界。
- 顺带把 `--help` 的 "16 modules total" 改成 64。

#### 代价（都是可数的）

| 项 | 旧 | 新 |
|---|---|---|
| 窗口表行数（24 B/行） | 22 行 = 528 B | 70 行 = 1,680 B |
| 每模块 funcref 窗口 | 4,096 槽 | 4,096 槽（不变） |
| 共享 funcref 表 | 16,384 槽（其实只放得下 3 个模块 + 进程窗口） | 266,240 槽 = 4,096 × (64 + 1) |
| 共享 Memory（IR/安装器） | 64 MiB | 1 GiB |
| 固定数组 | 16 | 64（`Linker`/`WMem.mod_host[]`/`WImage`/direct 的每模块数组） |

静态单模块路径一个新条目都不碰：`--stats` 仍是 `windows=7 mem_pages=484 modules=1`。

#### 还拒绝什么（都具名、都带数字、都在写产物之前）

- **>64 个模块**：`x64.link` 的 `link_add_input`（"more than %u modules (MODULE_MAX)"）；
  实测把 91 个 `--lib` 递上去得到
  `x64lang: --lib: the program is limited to 64 modules (MODULE_MAX)`。
- **单镜像 >256 MiB**：`x64.elf` 的 `guest image span exceeds IMAGE_MAX`（`TOO_BIG`）。
- **闭包模块字节合计 >2 GiB**：resolver 的 `E_DYN_CLOSURE_TOO_LARGE`（带模块数/字节/上限），
  因为所有镜像共享同一个 wasm32 线性内存。
- **IR/安装器闭包 >1 GiB**：`x64-docker-guest.mjs` 的 `EDYNAMICPLAN`（带模块数/字节/Memory）。
- **镜像装不进 wasm32 内存**：`x64.wasm.module` 的 "does not fit wasm32 memory" 与
  soft-MMU host offset 范围检查，都打印数字。
- **表行数 >70**：`wl_emit_xlate` 的 "the soft-MMU window table has no usable geometry"。

#### 验证

- **静态钉值一位不动**：`/tmp/bb_static --argv busybox,--list --soft-mmu` →
  `42,215,441` B、sha256 `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`，
  `funcs=3921 blocks=75178 … modules=1`、`soft_mmu=1 windows=7 mem_pages=484`。
  在"27 片树 + 本补丁"的全新副本上重建也得到同一串数字。
- **真实对**（alpine:3.22 busybox + musl，direct）：`--list` 2,031 B、`echo hello` 6 B，
  都 exit 0、逐字节不变。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8`
  → `405/405`、`mismatched 0`。
- **单测**：`wasm/module 186`、`wasm/lower 4`、`wasm/blocks 13`、`wasm/encode 4`、
  `wasm/flags 9`、`wasm/alu 23`、`lift 512`、`link 53`（+1，TLS 上移用例）、`decode 129`、
  `elf 20`，全 0 failure。
- **`M2 L18`**（新）：17 个 DSO 首尾相连（每个只声明 1 个 `DT_NEEDED`，所以闭包是 18 个
  模块而不是"一个模块 17 个 NEEDED"），`fn0()` 累加 17 个模块的返回值，退出码 42；
  `--stats` 的 `modules=18`、`windows=24`（5 进程 + 1 scratch + 18 模块行），
  direct 产物 52,903 B 跑出 exit 42。另一条腿是一个 `.bss` 20 MiB 的 DSO：
  `mem_bytes=51,576,832 > 20,971,520`，`touch_big()` 写 `+19 MiB` 那一字节后 exit 42
  ——旧的 `IMAGE_MAX` 在解析这一步就会拒。
- **真实 alpine:3.22 根里的 >16 模块闭包**（这一项要证明几何不是只在合成件上成立）：
  `apk add --no-cache ncurses-libs oniguruma libmd libbsd libedit jq libtasn1 acl attr
  libcap libcap-ng libseccomp popt libgpg-error libksba npth libeconf libsmartcols
  libuuid libblkid libmount libfdisk libbz2` 之后，`/bin/busybox` 加 17 个真实 DSO
  （`libacl`、`libattr`、`libbz2`、`libcap`、`libeconf`、`libgpg-error`、`libmd`、
  `libncursesw`、`libnpth`、`libonig`、`libpopt`、`libpsx`、`libseccomp`、`libsmartcols`、
  `libtasn1`、`libz` + musl）→ `modules=18 windows=24`、`unsupported_insns=0`、
  产物 **56,877,401 B**，`busybox --list` 仍是 **2,031 B**、exit 0（与原生逐字节相同）。
- **node 的真实闭包**：resolver 对 `/usr/bin/node` 给出 **20 个模块 / 74,911,232 B**
  （旧 resolver 会在第 17 个模块上 `E_DYN_TOO_MANY_MODULES`；旧 lifter 在 `--lib` 第 17 个
  上就拒绝）。lift 本身停在**与本片无关的既有拒绝**上，不是几何：
  `bad symbol name offset at 0x000000000025832b`——node 有一个 520 字符的 C++ mangled 名，
  超过 `x64.elf` 的 `NAME_MAX = 512`（先把 `IMAGE_MAX` 抬到 256 MiB 才看得见它，旧树更早
  死在 16 MiB）；即使抬了 `NAME_MAX`，它的 `libcrypto`/`libicu*` 还带 `DT_SYMBOLIC`
  （既有拒绝），所以 node 的 boot 不在本片的判据里。
  **§9f.13 把这堵墙清掉了**，并量准了三处：`0x25832b` 是 `st_name`（`.dynstr` 内偏移，
  不是文件偏移）、那个名字 520 B、整个闭包最长 691 B。清掉之后露出来的第一道墙是
  `NEEDED_MAX`（node 自己要 17 个 `DT_NEEDED`，上限 16），上面猜的 `DT_SYMBOLIC` 排在它后面。

#### 已知的、与本片无关的既有缺口（现场记录，不在这里修）

- `0f c4`/`0f c5`（`pinsrw`/`pextrw`）、`0f 65`/`0f 69`/`0f d3`、AVX 的 `c4`/`c5`
  仍是解码缺口：`libgcc_s`、`libpcre2`、`libstdc++`、`libzstd`、`liblz4`、`liblzma`、
  `libsimdjson`、`libsimdutf`、`libnettle`、`libgmp`、`libwebp`、`libharfbuzz` 因此 lift 不了。
- **带 `PT_TLS` 的 DSO** 会让整个程序跑成 exit 0 且无输出：加 `libuuid` 或 `libcap-ng`
  的 9 模块闭包 `busybox --list` 输出 0 B（2..7 模块都正常，`libeconf`/`libpopt` 也正常）。
  这是多模块 TLS 布局的既有问题，与模块数无关；所以上面那条 18 模块真实 lift 只挑了
  无 `PT_TLS` 的 DSO。IR 侧的 `X64_RTLD` 与 direct 侧都需要单独一片来修。
- 版本化符号（`MD5Update@@LIBMD_0.0`、`SP`/`tgetnum` 等）在"未带版本引用 → 带版本定义"
  时仍报 "which no module defines"，`libbsd`/`libedit`/`libreadline`/`libjq` 因此进不来。

### 9f.9 三条 fence 在 direct 后端（`d3-s6c-fences`，S6c）

补丁是 `tools/x64lang/patches/d3-s6c-fences.patch`，接在 `d3-s6b-unbounded-modules`
之后（本链第 30 片，零 offset、零 fuzz，6 个文件）：
`src/x64/wasm/lower.c6`（+58 −0，`WM_LFENCE`/`WM_MFENCE`/`WM_SFENCE` 三个 mnemonic 值、
`WD_FENCE` 与 `wl_fence`、三条 `WD_ROWS` 行、`wl_insn` 的一个 case）、
`src/x64/wasm/module.c6`（+161 −6，`wm_t_build` 拆出 `wm_t_build_keep` 让测试直接拿产物，
新增 LEB/body 解析助记与"三条 fence 各发一条显式 nop"的用例）、
`src/x64/decode/tests.c6`（+104 −0，`0f ae` 组的正/负两张表）、
`tests/fixtures/fencesdirect.c`（新，262 行 / 9 个记录）、
`tests/run.sh`（+16 −0，一行 `build_fixture` 与一个 `d6_case`）、
`docs/semantics.md`（+19 −1，§2.12.2 的"两个后端各发什么"）。

#### 墙在哪

`0f ae /5,/6,/7`（mod=3）三条 fence 的**解码一直都在**：`0f ae f8` 早就解成 `M_SFENCE`，
IR 链的 `tests/fixtures/fences.c` 在三条后端上钉着它（§8m）。缺的是 direct 后端的体：
`WMnem` 里没有这三个值、`WD_ROWS` 里没有这三行，于是 `wl_covers()` 说"不覆盖"，
拒绝行就是它自己的名字：

```
x64lang: /home/winger/.local/bin/uya-agent: 0x000000000089b62b [0f ae f8] sfence unsupported by the direct backend
```

uya-agent 的 `--survey` 把这一笔数得很清楚：`refused=21`，其中 `sfence=9`
（`lfence`/`mfence` 在这个闭包里没有），全部落在 musl 的
`__memcpy_sse2_unaligned_erms` / `__memmove_sse2_unaligned_erms` 里
（`0x898e5a`、`0x89b62b` …；`objdump -d` 全量清点是 19 处）。

#### 改了什么

- **`wl_fence` 只发一条 wasm `nop`，而且是显式的**。fence 约束的是**别的**线程观察本线程
  访问的次序，不改任何 guest 能读回的值；这个 guest 是单线程的（direct 后端不发 wasm
  threads、不发 shared memory、不发 atomics，每条 guest 访存就是普通 wasm load/store），
  而 wasm32 的内存模型对单线程的每一条访问本来就给了次序。所以"这条指令什么都不用做"
  在这里是**精确**的，不是省事。
- **为什么不是 `WD_NOP`**：`0x90` 是"这条指令本来就没有语义"，fence 是"这条约束由本后端
  的内存模型提供"。而且它**必须看得见**：一条被静默丢掉的指令，未来真做多线程 guest
  （shared memory + wasm atomics）时，走 body 找 fence 点的那个遍历就会漏掉它；显式 nop
  把次序点留在那里，同时声明"这一版已经提供了"。所以 `WD_FENCE` 是独立的一类。
- **两条后端只有一个口径**（`docs/semantics.md` §2.12.2）：IR 链发 `fence seq_cst`
  （三者里最强的那个，因为优化器可以围绕它重排），direct 发显式 `nop`。这一条写在
  同一处，两边都不许各说各的。
- **块模型一字不动**：fence 不是块出口（`wb_cond_flow` 只认 `WM_JCC`/`WM_JRCXZ`，
  `src/x64/wasm/blocks.c6`），所以 leader、`wb_edges` 的默认臂（fall-through）与
  reason 4 的 dispatcher 记账，都与"没有这条指令"时相同；变的只是那个 body 里的一个字节。
  `tests/fixtures/fencesdirect.c` 把 fence 放进循环体（真回边）和 `cmpl`+`jne` 之前，
  就是让这条成立性可观测。
- **解码器只加测试，不改行为**：`0f ae /5,/6,/7` 的 mod=3 仍是三条 fence（r/m 与 REX
  字段忽略）；`/0` `fxsave`、`/1` `fxrstor`、`/2` `ldmxcsr`、`/3` `stmxcsr` 的访存形式
  与 `f3` 版的 `incssp` 各自保持原状；`/4` `xsave`、`/7` `clflush` 的访存形式仍是具名拒绝。

#### 验证

- **夹具**（`tests/fixtures/fencesdirect.c`）：原生跑与 direct 产物跑都是 9 行 `ok`、
  exit 0，stdout **逐字节相同**；`--stats` 是 `unsupported_insns=0`、`bytes=14198`、
  `instructions=138`。`tests/run.sh` 里 `build_fixture` 与 `d6_case` 各一行。
- **单测**：`wasm/module 199`（+3：本条，加上被它 import 的两条 decode 用例）、
  `decode 141`（+2）、`lift 512`、`link 53`、`elf 20`、`wasm/lower 4`、`wasm/blocks 13`、
  `wasm/encode 4`、`wasm/flags 9`、`wasm/alu 23`，全 0 failure。
- **模块级钉子**：`wasm/module` 的新用例把 `lfence;ret`、`mfence;ret`、`sfence;ret` 三个
  产物与 `nopl (%rax);ret`（同样 3 字节）比：三个产物**逐字节相同**，各自比参照多**正好
  1 字节**，且那 1 字节就是 `WOP_NOP`。
- **静态钉值一位不动**：`/tmp/bb_static --argv busybox,--list --soft-mmu` →
  `42,215,441` B、sha256 `43f6c48a…4f631`（这个闭包里没有 fence）。
- **真实对**（alpine:3.22 busybox + musl，`--lift-all`）：`echo hello` 6 B、`--list`
  2,031 B，都 exit 0；两个产物 `33,377,179` B / `74047c88…` 与 `33,377,167` B /
  `ffd99df0…`，与打补丁前的两个产物 **`cmp` 逐字节相同**——这对闭包里同样没有 fence，
  所以这一片在这两个产物上一位都没动，这本身就是"没碰别的东西"的证据。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8`
  → 405 个 applet、`mismatched 0`。
- **几何两套不动**：`node tools/x64-docker-dynamic.test.mjs` 29/29、
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **uya-agent**：`--lift-all` 不再死在 sfence 上，改死在
  `0x00000000008adf11 [0f ae 44 24 40] x87`（`0f ae /0` 的访存形式 = `fxsave`，分类是
  `M_X87`）；`--survey` 的 `refused` 从 21 降到 12（`sfence=9` 消失，剩
  `xend=1 x87=1 rdtsc=1 xabort=1 tzcnt=1 incssp=1`），`blocks` 111,713 → 112,038、
  `instructions` 757,793 → 759,188：多出来的是**原来整个函数被拒而没发**的那部分，
  不只是 fence 自己。

#### 还拒绝什么、下一道墙

- **同一族的其余成员**：`/0` `fxsave`、`/1` `fxrstor`（`M_X87`：direct 的 x87 是逐指令
  的栈机模型，没有 512 字节 `FXSAVE` 映像这个概念）、`/2` `ldmxcsr`、`/3` `stmxcsr`
  （解码出来了，direct 没有 MXCSR 这个寄存器模型）。uya-agent 现在的前三道墙按顺序是
  `0x8adf11 [0f ae 44 24 40] x87`（fxsave）、`0x8fead5 [f3 48 0f ae ea] incssp`，
  以及 `xend`/`rdtsc`/`xabort`/`tzcnt` 各一。
- **下一道最大的墙仍是 AVX**：VEX 的 L=1（YMM）与 EVEX 一律还在拒绝里（§9f.7 的清点：
  uya-agent 1,148,438 条指令里 VEX 4,246、EVEX 1,637），这一片没碰它们。

### 9f.10 `fxsave`/`fxrstor` 与 MXCSR 在 direct 后端（`d3-s6d-fxsave-mxcsr`，S6d）

补丁是 `tools/x64lang/patches/d3-s6d-fxsave-mxcsr.patch`，接在 `d3-s6c-fences`
之后（本链第 31 片，零 offset、零 fuzz，7 个文件，1 个新增）：
`src/x64/wasm/lower.c6`（+263 −37：`xw_fxsave`/`xw_fxrstor`、`wl_align16_tmp`、
`XM_IMAGE`、`wl_xlate_tmp`/`wl_guard` 的宽度 `u8` → `u32`）、
`src/x64/decode/sse.c6`（+35 −7：`/4../7` 各自按名字拒绝、mod=3 的 `#UD`）、
`src/x64/decode/tests.c6`（+160 −0：四种访存形式的拼写与四种拒绝）、
`src/x64/wasm/module.c6`（+15 −18：那条"子集外指令按地址/字节/名字报"的钉子
改到 `0f 31`）、`tests/fixtures/fxsavedirect.c`（新，474 行 / 31 个记录）、
`tests/run.sh`（+49 −0：两条 `build_fixture`、一个 `d6_case`、一条对齐腿）、
`docs/semantics.md`（+58 −2：§2.12.3，两条后端的唯一口径）。

#### 墙在哪

§9f.9 结束时 uya-agent 的 `--lift-all` 死在

```
x64lang: /home/winger/.local/bin/uya-agent: 0x00000000008adf11 [0f ae 44 24 40] x87 unsupported by the direct backend
```

`0f ae /0` 是 `fxsave`，解码层早就把它解成 `M_X87` + `X87_FXSAVE`（§2.12 的
IR 链一直在用），缺的是 direct 的**体**：这个模型没有"512 字节 FP 映像"这个
概念。它和 `ldmxcsr`/`stmxcsr` 是同一条 `0f ae` 组、同一个 MXCSR 字，所以
一片处理：映像的 mxcsr@24 必须是**在线**的那个字，否则 save/restore 之后
`stmxcsr` 读到的值与映像里写的值会分家。

**先纠正 §9f.9 的一处清单错误**：`/2` `ldmxcsr`、`/3` `stmxcsr` 在 direct
后端**本来就已经实现**（基线树里 `wl_ldmxcsr`/`wl_stmxcsr`/`WD_MXCSR` 两行/
`WG_MXCSR` 全局/`wl_rc` 都在，`grep` 一查就是），并不是"没有 MXCSR 寄存器
模型"。这一片没有重写它们——这正是"构造上同一个字"的意思：映像去**用**它，
而不是再造一份。夹具因此把四条路径（`ldmxcsr`、`stmxcsr`、`fxsave`@24、
`fxrstor`@24）的交点钉成记录。

#### 改了什么

- **映像逐字段发射，而且是内联的**。`xw_fxsave` 在 `wl_x87` 里直接发：
  cw@0、sw@2、缩写标记字@4、byte 5 保留写 0、FOP@6、FIP@8、FDP@16、mxcsr@24、
  mxcsr_mask@28 = `0x0000ffff`、`ST(i)` 在 `32+16i`（逻辑顺序，载荷后 6 字节写
  0）、`XMM(i)` 在 `160+16i`、416–511 **一个字节都不动**。为什么不抽成 helper：
  XMM 寄存器是每函数的 v128 局部（`WL_XMM_BASE`），helper 看不见调用者的局部，
  半个映像比具名拒绝更坏。第一版把前 6 个字节分三次写，结果 byte 5 留着客户机
  的 `0xaa`——现在的写法是**一个 8 字节 store**，因为硬件把 byte 5 也写 0。
- **整个 512 字节一次窗口探测**。`wl_xlate_tmp`/`wl_guard_tmp`/`wl_guard` 的
  `width` 从 `u8` 放宽到 `u32`（其它调用者仍是 1/2/4/8/16），`fxsave`/`fxrstor`
  传 512。分 16 次探测会出现"图像写到一半才 fault"，硬件在这里是整条指令
  成功或整条失败。
- **对齐规则抽成一处**：`wl_align16_tmp` 从 `wl_sse_mem` 里提出来，两条
  `0f ae /0,/1` 与对齐 SSE 形式共用 reason 6。顺序是**先对齐、后翻译**，
  与硬件的 fault 次序一致。
- **`fxrstor` 的方向**：mxcsr 先装（这样"回装的 TOP"在放第一个载荷之前就在
  位），然后 cw `(v & 0x1f3f) | 0x0040`、sw `& 0x7f7f`、载荷按逻辑顺序放回
  `(新 TOP + i) & 7`，缩写标记字按**物理**槽号展开（占用 → 该载荷的分类，
  空 → 11），最后 16 个 XMM。载荷按槽号而非物理号索引，才能让旋转过的栈
  旋转着回来。
- **`/4../7` 各自按名字拒绝**：`xsave (0f ae /4)`、`xrstor (0f ae /5)`、
  `xsaveopt (0f ae /6)`、`clflush (0f ae /7)` 四条消息各自带名字（整程序
  survey 才分得清撞上哪一种），mod=3 的 `/0../4` 报 `#UD` 而不是"缺功能"。
  `xsave`/`clflush` 的 `lf_skip_feature` 分类不变。
- **`module.c6` 那条钉子按它自己的注释搬家**：`0f ae 00`（fxsave）已经能下降
  了，所以夹具改到 `0f 31`（`rdtsc`），并把"下一片让这条也下降时同样要搬家"
  写回注释里——没有弱化、没有删测试。
- **既有偏差不顺手改**：`fldcw`/`fldenv` 存 `v & 0x1f3f`（丢掉架构强制的
  bit 6），只有 `fxrstor` 用了完整规则。试过一起修：静态 busybox 钉值从
  `42,215,441` 变 `42,215,473`（+32 B，每个装控制字的点 +3 B），真实那一对
  +264 B——这条片没有资格动那些字节，所以回退了，记在这里交给管控制字的
  那一片（`docs/semantics.md` §2.12.3 也点名了）。**收口：这条偏差已由 S6p
  （`d3-s6p-fpu-control-bit6`，§9f.22）关闭**；上面的原文是写本片当时的状态，保留不改。

#### 验证

- **夹具**（`tests/fixtures/fxsavedirect.c`）：原生与 direct 产物都是 **31 条
  记录、exit 0、stdout 逐字节相同**；`--stats` 是 `unsupported_insns=0`、
  `bytes=74679`、`instructions=495`、`funcs=11`、`blocks=73`。记录的形状：
  镜像逐字段（`head`/`mx`/`st0..st6`/`st7w`/`pad`/`fipfdpw`/`xmm0`/`xmm0hi`/
  `xmm15`/`tail`）、save→clobber（`fninit` + 三次 push + 16 个 XMM 清零）→
  restore 的整机状态（`rtcw`/`rtwords`/`rtmx`/`rtx87`/`rtxmm`）、MXCSR 四条
  路径（`mxreset`/`mxset`/`mxinimg`/`mxrestore`/`mxback`）、FZ/DAZ 的搬运
  （`mxcarry`/`mxcarry2`）、RC 被遵守（`rcnear`/`rctrunc`：RC=00 下
  `cvtsd2si(2.7)` = 3、RC=11 下 = 2）。
- **对齐腿**（`-DFXS_ALIGN`）：原生 SIGSEGV（139），提升程序 exit 132、
  `guest trap at 0x0000000000401005 reason 6 (misaligned SSE memory operand)`。
  reason 6 的文字说 SSE 是因为那张表比 x87 映像组更早（§8 冻结），地址与原因
  都是精确的。
- **单测**：`decode 141 → 143`（+2）、`wasm/module 199 → 201`（同一条 +2 被
  import 进来，本条没加用例）、`lift 512`、`link 53`、`elf 20`、`wasm/lower 4`、
  `wasm/blocks 13`、`wasm/encode 4`、`wasm/flags 9`、`wasm/alu 23`，全 0 failure。
- **静态钉值一位不动**：`/tmp/bb_static --argv busybox,--list --backend=direct
  --soft-mmu` → `42,215,441` B、sha256
  `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`，与**基线
  构建**的产物 `cmp` 逐字节相同（这个闭包里 `0f ae` 是 0 处）。
- **真实对**（alpine:3.22 busybox + 镜像自带 musl，`--lift-all`）：`echo hello`
  6 B、`--list` 2,031 B，都 exit 0；两个产物 `33,377,179` B / `74047c88…` 与
  `33,377,167` B / `ffd99df0…`，与**基线构建**逐字节相同——这个闭包里 musl
  有 11 处 `0f ae /2,/3`，但它们所在的函数不在本次发射的计划里（两边的
  `--stats` 行一字不差：`funcs=4197 blocks=59390 instructions=231740 …`），
  所以这一片在这两个产物上一位都没动。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend
  direct --jobs 8` → 405 个 applet、`mismatched 0`、24.8 s（guest 用本片的
  x64lang 重出，42,291,892 B）。
- **几何两套不动**：`node tools/x64-docker-dynamic.test.mjs` 29/29、
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **补丁本身**：全新 `/tmp/v6c` 副本 `patch -p1 -F0` 干净（7 文件、无 reject、
  零 offset），`diff -r src tests docs` 与施工树完全相同，`sh build.sh` 通过
  （24,092,195 B / 66,803 符号），用它重出静态 busybox 产物 sha 与上面逐字节
  相同。
- **uya-agent**：`--lift-all` 不再死在 fxsave 上，改死在
  `0x00000000008bcd33 [0f 31] rdtsc unsupported by the direct backend`；
  `--survey` 的 `refused` 12 → 11（`x87=1` 消失），剩下的正是预期的五种、
  各一处：`xend=1 rdtsc=1 xabort=1 tzcnt=1 incssp=1`；`blocks` 112,038 →
  112,039、`instructions` 759,188 → 759,204（多出来的是原来整个函数被拒而没发
  的那部分）。`0x8adfd8` 的 `xsave` 仍是 `lf_skip_feature` 的 skip，不是拒绝。

#### 还拒绝什么、下一道墙

- **`0f ae` 组剩下的成员**：`/4` `xsave`、`/5` `xrstor`、`/6` `xsaveopt`、
  `/7` `clflush`（各自具名拒绝），以及 `/0../4` 的 mod=3 形式（`#UD`）。
  `fxsave`/`fxrstor` 映像里 416–511 的 XSAVE 扩展区**不写**正是因为它们还没被
  建模：写 0 就是编造。
- **下一道墙是 `rdtsc`（`0x8bcd33 [0f 31]`）**，不是 §9f.9 猜的 `incssp`：
  按地址序 `rdtsc` 先到。之后是 `incssp`（`0x8fead5 [f3 48 0f ae ea]`）、
  `xend`、`xabort`、`tzcnt`，各一处。这五条都不在这一片里修。
- **控制字的既有偏差**：`fldcw`/`fldenv` 的 bit 6（见上）。修它会让静态钉值
  移动 32 B、真实对移动 264 B，所以它需要一个明确说"这一片就是要动这些字节"
  的补丁。**已由 S6p（§9f.22）关闭**：那一片就是明说要动这些字节的补丁。
- **下一道最大的墙仍是 AVX**：VEX 的 L=1（YMM）与 EVEX 一律还在拒绝里（§9f.7
  的清点：uya-agent 1,148,438 条指令里 VEX 4,246、EVEX 1,637）。

### 9f.11 五条单点指令在 direct 后端（`d3-s6e-misc-opcodes`，S6e）

#### 墙在哪

§9f.10 的收尾把下一道墙列成五条、各一处：`rdtsc`（`0x8bcd33 [0f 31]`）、
`incssp`（`0x8fead5 [f3 48 0f ae ea]`）、`xend`、`xabort`、`tzcnt`。`--survey`
的账是 `refused=11`，其中 `xend=1 rdtsc=1 xabort=1 tzcnt=1 incssp=1`，另外 6 处
是块模型的形状拒绝（与本片无关，见下）。这五条**都不是"接线没接上"**：解码器
全都建模了（§2.2/§2.10/§2.14/§2.17/§2.18），缺的是 direct 后端的下降行，而每
一条的下降都要先回答一个语义问题——`rdtsc` 读的是宿主状态、`xend`/`xtest` 需要
事务状态、`rdssp`/`incssp` 需要影子栈、`xabort`/`xbegin` 需要事务体的可执行性。
所以这一片的工作量不在代码量，在**每条给出可辩护的答案并钉住**。

#### 改了什么

**`tzcnt`/`lzcnt`（`f3 0f bc`/`f3 0f bd`）——唯一"不是模型问题"的一条。**
`wl_countscan`：`wl_flags_materialise` 之后把目的旧值存进 `WL_SSE`、源进
`WL_SSE2`，`tzcnt` 走 `i64.ctz`、`lzcnt` 走 `i64.clz - (64 - 宽度)`，零源用
`select` 取宽度（wasm 的 `select` 条件为真时取**第一个**操作数，所以宽度在前、
计数在后），写入按 `wl_put_gpr` 的 16 位并入 / 32 位清零 / 64 位整写。flags 与
IR 链逐位相同：`CF = 源 == 0`、`ZF = 计数 == 0`、`SF/OF/PF` 清零、`AF` 不建模。
**这里是本片唯一的实现 bug，也是它被抓到的过程**：`ZF` 最初对**合并后**的临时
槽做零测试，16 位形式把目的高 48 位并进来之后，`tzcnt ax, ax` 配源 1 的结果是
`0x1122334455660000`，零测试为假 → `ZF` 丢。IR 链的 `tests/fixtures/tzcnt.c`
跑 direct 后端时 `tz16.1`、`lz16.msb`、`lz16r.msb` 三行对不上，修复是把零测试
改成 `(计数 & 宽度掩码) == 0`。

**`rdtsc`（`0f 31`）——不新增导入。** direct 模块的 ABI 只有三项
（`linux.syscall`、`env.__x64_bad_addr`、`env.__x64_trap`），而 c6os 的适配层
按白名单收导入，所以不能为它加一个 `__x64_rdtsc`。落地方式是让 rdtsc 走
`linux.syscall(228, CLOCK_MONOTONIC, ts, 0,0,0,0)`：与 IR 链的运行时**同一个
时钟、同一份 `sec*1e9 + nsec` 构造、同一个 `now < last → last` 的钳制**，钳制
状态放在模块低页的 `0x190`/`0x1a0`（`--soft-mmu` 下这两个偏移要减去窗口
scratch 基址）。指针由 `WM_SYS_PTR` 的 `{228, 2, 0}` 行在软 MMU 下先翻译成线性
偏移，和 `uname` 的缓冲区同一机制。**宿主时钟服务失败（负 errno）不是 0**：
模块发 `env.__x64_trap(rip, 9)`——新增原因号 9「宿主拒绝了这项服务」
（`WT_HOST`），1..8 一位没动，语义是"客机读不到时间就停下"，与 IR 链运行时
`__x64_rdtsc` 服务失败时 `exit(1)` 同义（不同后端各自的失败通道）。`rdtscp`
（`0f 01 f9`）仍是拒绝，但**从组名改成具名**：诊断现在写清是 `TSC_AUX` 这个
寄存器不可建模，因为 `rdtsc` 可下降之后泛化的组名让人无从判断。

**`xend`/`xtest`/`xabort`/`xbegin`（`0f 01 d5/d6`、`c6 f8 ib`、`c7 f8`）——
按 ISA 而不是按"宿主有没有 RTM"。** 模型不声明 RTM（§2.10），所以在模型里
`xend`/`xtest` 就是 `#UD`：两者与 `ud2` **同一个 body**（reason 3，模块里按
字节相同来钉，不另写一份）；`xabort` 在事务外是体系结构规定的 no-op，用
`WD_NOP` 行（一个字节都不发）；`xbegin` 写 `EAX = 4` 后**无条件下转 fallback**。
后者带来本片唯一的结构性改动：`xbegin` 在块模型里是**单后继终止指令**，和
`jmp` 同一类（新增 `wb_jump_flow`，不改 `wb_cond_flow`——它没有条件），fallback
目标成为唯一后继，事务体那一段成为**不可达块但仍被提升**（客户机可以用地址
进入，模型只是从不进入）。fallback 目标落在别的函数里时按名字拒绝：一个挂在
别的函数上的 fallback 只能猜成尾调用，那等于"声称 abort 了一个从未开始的事务"。

**`rdssp`/`incssp`（`f3 [REX.W] 0f 1e /1`、`f3 [REX.W] 0f ae /5`）——最小但
完整的建模。** `rdssp` 写 0（关闭影子栈时体系结构就是这么规定的，也是
`_Unwind_Resume` 的 `test %rdx,%rdx; je` 依赖的那 0），写入按目的宽度；`incssp`
发一条**显式 wasm `nop`**，与 `d3-s6c` 的 fence 同一处理——"读一下计数寄存器、
什么都不改"是完整语义，但它必须在字节流里留下痕迹，否则"根本没写这条指令"与
"写对了"在模块字节上无法区分，也就无法用模块差分回归。

**语义归属**：这一片**没有新语义**。五条指令的模型都在 lifter 的
`docs/semantics.md` 里：`tzcnt`/`lzcnt` §2.2 那一行、`rdtsc` §2.14、
RTM 组 §2.10、CET 两条 §2.17/§2.18。本片新增的是那份文档的
**§2.28「direct 后端的 S6e 单点补口」**：一个模型两条下降路径，§2.28 只写
direct 侧的落地形态和它多受的两条约束（ABI 不许长出新导入、trap 原因号只能
扩不能改），并在 §2.10/§2.14/§2.17/§2.18 各留一行指过去。

#### 数字（全部 `--backend=direct`）

- **静态钉值一位不动**：`/tmp/bb_static --argv busybox,--list --backend=direct
  --soft-mmu` → `42,215,441` B、sha256
  `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`，与基线
  构建 `cmp` 逐字节相同；四种组合（plain `38,923,663` / soft `42,215,441` /
  `--lift-all` `38,992,925` / 两者 `42,291,912`）全部逐字节相同，`--stats` 行
  一字不差（`coverage=86` 不动——这个闭包里这五条是 **0 处**）。
- **真实对**（alpine:3.22 busybox + 镜像自带 musl，`--lift-all --soft-mmu`）：
  `echo hello` 6 B、`--list` 2,031 B；`33,377,179` B / `74047c88…` 与
  `33,377,167` B / `ffd99df0…`，与基线构建逐字节相同（这个闭包里也是 0 处）。
- **uya-agent**：`--survey` 的 `refused` **11 → 6**，五个具名拒绝
  （`xend=1 rdtsc=1 xabort=1 tzcnt=1 incssp=1`）全部消失；`blocks` 112,039 →
  **112,554**、`instructions` 759,204 → **760,752**、`dispatcher` 2,477 →
  **2,482**、`syscalls` 103 → **104**（多出来的一处就是 rdtsc 的
  `clock_gettime`）；`plan/reached/emitted/functions` 不变。剩下的 6 处
  `refused` 是**同一批块模型拒绝**（下面记了），与本片无关。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend
  direct --jobs 8` → 405 个 applet、`mismatched 0`。
- **几何两套不动**：`node tools/x64-docker-dynamic.test.mjs` 29/29、
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试 0 失败**：`c6c -test` 逐模块 decode 143、wasm/module 201、lift 512、
  link 53、elf 20、wasm/lower 4、wasm/blocks 13、wasm/encode 4、wasm/flags 9、
  wasm/alu 23。

#### fixture

- `tests/fixtures/miscdirect.c`（`d6_case miscdirect`，native-对-direct 逐字节
  差分）：`tzcnt`/`lzcnt` 在 16/32/64 位上的普通值与**零源的宽度答案**、
  `CF`/`ZF` 两个定义 flag（源 1 让两者背离）、`rdtsc` 的**性质**（非递减、会
  前进、两半都写、种子被覆盖、不动 flags）、`xabort` 在事务外的 no-op（CPUID
  无 RTM 的宿主跳过执行，两个后端打印同一行）。
- `tests/fixtures/miscdirect_tsx.c`（两个 leg：`xend`/`xtest`）：打印一行 →
  执行 `0f 01 d5`/`0f 01 d6` → 必须停在 reason 3、退出 132，且后面那行
  `SURVIVED` 永不打印（模型若静默 no-op 会以退出码 0 通过，所以这条腿查的是
  退出码而不是文本）。
- `tests/fixtures/miscdirect_cet.c`：`rdsspq`/`rdsspd` 写 0（32 位写清高半）、
  `incsspq`/`incsspd` 的计数寄存器整 64 位不变、`rsp` 不动、`CF`/`ZF` 存活。
  宿主没有 CET，所以是 lifted-only。
- **复用 IR 链的三条腿**：`tests/fixtures/tzcnt.c`（差分）、`xbegin.c`、
  `rdtsclink.c`（lifted-only）本片起也在 direct 后端上跑——两条下降路径因此被
  **同一份期望**约束，`rdtsclink.c` 同时是"速率是构造出来的 1 GHz"在没有 IR
  运行时的 direct 模块上的唯一运行时证明。
- 模块级钉子：`src/x64/wasm/module.c6` 的"子集外指令按地址/字节/名字报错"用例
  从 `0f 31` 移到 `0f 01 f9`（`rdtscp`），并按它自己的规矩写明理由——
  **S6e 之后解码器建模的指令全部有下降**，`unsupported_insns` 在语料里恒为 0，
  剩下的拒绝只有解码器的具名形式拒绝与块模型的形状拒绝；`wm_unsupported_line()`
  因此在本用例里断言"保持为空"（那份缓冲仍留给下一个下降期拒绝）。
  `src/x64/decode/tests.c6` 的 `rdtscp` 用例改成钉具名诊断（`rdtscp` +
  `TSC_AUX` 两个子串）。

#### 还拒绝什么、下一道墙

- **块模型的 6 处形状拒绝**（本片前后都是 6，与本片无关）：`--survey` 的
  `refusal_first` 现在是 `0x8ecab0`，即 `_dl_mcount` 的函数入口，报文是
  `branch target is not an instruction boundary of this function`——这是
  `_dl_mcount` 里某条分支的目标不落在解码出的指令边界上（解码分歧或跳进数据
  的形状），既不是"指令不支持"也不是本片能改的地方。它挡住了 uya-agent 的
  整机提升：`node tests/direct_host.mjs <wasm> --expect-exit 0` 那条接受线因此
  **没有**跑起来（提升本身在写产物之前就以这个错误退出，退出码非 0）。要过它
  需要按函数逐个核对解码长度与跳转目标，那是独立的一片。
- **软 MMU 的零长度缓冲区**：`write(fd, buf, 0)`（任何长度为 0 的缓冲区参数）
  在 `--soft-mmu` 下会走 `__w_xlate` 并因为 `width > 0` 的条件失败，报
  `bad guest address … width 0`。这是既有缺口（`wl_emit_xlate` 本片没动），
  修它会改动**所有**软模式模块的字节、直接破坏本节的逐字节钉值，所以只在
  `tests/fixtures/miscdirect*.c` 里绕开（每个 `put` 至少写 1 字节）并记在这里。
  IR 链的 `rdtsc.c`/`rdssp.c`/`incssp.c` 正因为结尾那次零长度 flush 而不能
  直接搬到 direct 后端上跑，这也是本片自己写三个 fixture 的一半原因。
- **`rdtscp`**：仍是拒绝（具名，`TSC_AUX` 不可建模）。**`0f 01` 组其余成员**
  （`sgdt`/`sidt`/`lgdt`/`lidt`/`smsw`/`lmsw`/`invlpg`/`xsetbv`/`clac`/`stac`、
  `monitor`/`mwait`）仍是具名拒绝，**`xsave` 组**（`/4../6`）与 `clflush`
  仍是具名拒绝。
- **下一道最大的墙仍是 AVX**：VEX.L=1（YMM）与 EVEX 一律拒绝，与 §9f.10 相同。

#### 补丁本身

`tools/x64lang/patches/d3-s6e-misc-opcodes.patch`：在全新 `/tmp/v6d` 副本上
`patch -p1 -F0` 干净（无 reject、零 offset、零 fuzz），`diff -r src tests docs`
与施工树完全相同，`sh build.sh` 通过。

### 9f.12 跳进 LOCK 前缀之后是真正的指令边界（`d3-s6f-block-boundaries`，S6f）

#### 墙在哪

§9f.11 的收尾把下一道墙记成 `0x8ecab0`（`_dl_mcount` 的函数入口）、报文
`branch target is not an instruction boundary of this function`，并注明"要过它
需要按函数逐个核对解码长度与跳转目标，那是独立的一片"。这一片就是那片。

**它不是指令缺口**：`--survey` 的 opcode 桶在 S6e 之后是空的（`unsupported_insns=0`），
6 处 `refused` 全部是块模型的**形状**拒绝，而且是同一处。定位方式是给
`wb_leaders` 的边界检查加一条临时诊断，打印函数界、分支地址与目标，以及目标落在
哪条指令的第几个字节：

```
entry=0x8ecab0 end=0x8ecc90 branch@0x8ecbc2 len=2 mnem=jcc target=0x8ecbc5
inside: 0x8ecbc4 len=7 mnem=inc off=1 raw=f0 ff 05 55 48 42 00
```

`objdump -d` 对照：

```
8ecbb9  64 83 3c 25 18 00 00 00 00  cmp DWORD PTR fs:0x18,0x0  ; __libc_multiple_threads
8ecbc2  74 01                       je  8ecbc5                 ; 单线程：跳过 lock
8ecbc4  f0 ff 05 55 48 42 00        lock inc DWORD PTR [rip+0x424855]  ; narcs
8ecbc5         ff 05 55 48 42 00     inc  DWORD PTR [rip+0x424855]
```

**四个候选原因里是哪一条**：不是线性解码解同步（`[0x8ecbc4, 0x8ecbc5)` 之间只有
一个字节 `f0`，是一条完整的 legacy 前缀，不是立即数/位移/ModRM 的中段）；不是函数
被截短（`st_size` = 480 = `0x1e0`，`0x8ecab0 + 0x1e0 = 0x8ecc90`，与 `end_addr`
一致）；不是"客户机从不走的数据"（**两条后继都真的执行**，glibc 用这个形状在单
线程时省掉原子 RMW）。它就是清单里的第三条：**目标落在一条被当成一个整体的指令
内部，而客户机确实从那里进入**——跳过的正好是 `0xf0` LOCK 前缀，于是
`0x8ecbc5` 上是同一条指令的无锁形式（6 字节，结束地址与有锁形式相同）。

`docs/semantics.md` §1 的"jcc 的前缀跳过边界"规则**只覆盖函数入口**（
`lf_entry_inside` + `lf_vet_prefix_skip`，注释里已经点名 uya-agent 的
`0x8b6602 74 01`）；函数**内部**的同一个形状落在块模型的 leader 规则上，那条规则
没有这个例外，所以整函数拒绝。

#### 改了什么

**只在 direct 后端自己的解码里拆**（`src/x64/wasm/module.c6` 的 `wm_decode`，
新增 `wm_lock_split` + `wm_span_insn` + `wm_direct_flow` + `wm_lock_byte`）。
跨过目标的那条指令变成 `[f0]=nop` + `[裸 body]`，指令流仍连续、有序、总长度不变，
于是 `wb_find_insn` 的二分、`fall-through 是 i+1` 的规则、D5 的字节切分看到的字节
与拆分前完全一样，只是多了一个边界。**块模型的完整性检查一个字都没改**：
`wb_leaders` 仍然按同一条报文拒绝解同步的解码。

**为什么不在提升器里改**：`Insn.locked` 是**有语义**的，§2.7 把
`lock add/inc/dec/…` 下降成一条 `atomicrmw … seq_cst`，IR 链因此是原子语义；
而 direct 后端跑一个客户 CPU，`wl_xadd`/`wl_cmpxchg`/`wl_bit` 的注释早就写明
"load/modify/store 本身就是整个事务"，`wm_view` 也根本不把 `Insn.locked` 带进
`WInsn`。在提升器里拆会让 IR 链静默丢掉原子性；这条事实属于后端，所以拆分也
属于后端。两个后端共享的指令流一位没动，`lifter_blocks=104517` 因此不变。

**规则的三条证明义务**（§2.29 逐条展开）：目标必须由直接转移命名（`jmp`/`jcc`/
`jrcxz`/`xbegin`，即块模型会去查 `dst.disp` 的那些）；目标必须严格落在一条指令
内部且两者之间**每个字节都是 `0xf0`**；从目标独立解码出的指令必须**正好结束在
同一条指令的结束地址**上。第一条保证只处理"会被查的目标"，第二条把"解同步"挡在
外面（立即数/位移里的目标没有前缀串），第三条是让"前缀集合以后可以放宽"这件事
有可验证门槛的那道门（对 `0xf0` 恒成立，因为 LOCK 不改变长度）。

**顺带的一处宿主补口**（`tests/direct_host.mjs`）：整机提升过去之后，`uya-agent
--version` 在这台最小宿主上先撞 `unsupported syscall 267`（`readlinkat`），再撞
`160`（`setrlimit`）。两条都不是客户机 trap、也不是模型拒绝，而是宿主的系统调用
表里没有它们；按这个文件既有的口径（`getcwd` 固定 `/`、`prlimit64` 报无限制、
`rseq` 报 `-ENOSYS`）补两行：`readlinkat` → `-ENOENT`（这台宿主没有文件系统，
模型对"固件不提供的路径"就是这个答案，找 `/proc/self/exe` 的调用方会走兜底），
`setrlimit` → `0`（与 `prlimit64` 同一张不建模的表，同一个答案）。

#### 数字（全部 `--backend=direct`）

- **静态钉值一位不动**：`/tmp/bb_static --argv busybox,--list --soft-mmu` →
  `42,215,441` B、sha256
  `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`，与基线
  构建 `cmp` 逐字节相同；四种组合（plain `38,923,663` / soft `42,215,441` /
  `--lift-all` `38,992,925` / 两者 `42,291,912`）全部逐字节相同，`--stats` 五行
  一字不差（`coverage=95`、`blocks=75178`、`instructions=273379` 不动——静态
  busybox 是 musl，**这个形状一处都没有**）。
- **真实对**（alpine:3.22 busybox + 镜像自带 musl，`--lift-all --soft-mmu`）：
  `echo hello` 6 B、`--list` 2,031 B；`33,377,179` B / `74047c88…` 与
  `33,377,167` B / `ffd99df0…`，与基线构建逐字节相同（同样 0 处）。
- **uya-agent 的整机提升第一次成功**：`95,687,817` B 的 wasm。`--survey`：
  `refused` **6 → 0**、`blocks` 112,554 → **112,659**、`instructions` 760,752 →
  **761,186**、`dispatcher` 2,482 → **2,488**、`cfgs_irreducible` 2,269 →
  **2,275**、`first_refusal` `0x8ecab0` → `0`；`plan/reached/emitted/functions`
  不变（8230/7998/8140/8145），`lifter_blocks` 104,517 不变。
- **它跑起来了**：`node tests/direct_host.mjs /tmp/ua.wasm --expect-exit 0
  --save-out OUT` → exit 0、stdout **`uya-agent 1.1.0`**（16 B），与原生
  `~/.local/bin/uya-agent --version` 的 16 字节逐字节相同。第一次撞的**不是**
  guest trap，而是宿主 shim 缺 `readlinkat`/`setrlimit` 两条（见上），补上之后
  没有再 trap。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend
  direct --jobs 8` → 405 个 applet、`mismatched 0`。
- **几何两套不动**：`node tools/x64-docker-dynamic.test.mjs` 29/29、
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试 0 失败**：`c6c -test` 逐模块 decode 143、wasm/module **201 → 205**
  （本片 +4）、lift 512、link 53、elf 20、wasm/lower 4、wasm/blocks 13、
  wasm/encode 4、wasm/flags 9、wasm/alu 23。

#### 这个原因有多少个函数共享

**一处**。对 uya-agent 的 `.text`（5,242,367 B）做字节扫描，`jcc`/`jrcxz`/`jmp`
`rel8` 的位移正好是 `+1` 而下一个字节是 `0xf0` 的站点只有 **1 个**：`0x8ecbc2`
的 `74 01 f0`。`refused=6` 是**同一处被 6 个入口各撞一次**：`_dl_mcount` 本体
（`0x8ecab0`）加上提升器按 §1 的中段入口规则播种的 5 个入口（`0x8ecb06`、
`0x8ecb2c`、`0x8ecb3c`、`0x8ecb41`、`0x8ecb48`，界都是 `0x8ecc90`），每个都从
自己的起点线性解码到同一个符号末尾，因此都跨过同一个站点。修复是**解码层的
规则**而不是按函数特判，所以一处规则覆盖全部 6 个入口——`refused` 直接归零就是
这个覆盖的证据。`blocks +105` / `instructions +434` 是这 6 个入口的身体第一次
真的被发射出来（其中 5 个在此之前整块没发）。

#### fixture

`src/x64/wasm/module.c6` 四条用例（`wasm/module` 201 → 205）：

- **正例**：`_dl_mcount` 那 19 个字节原样发射；参照体是同一个程序只把 `74 01`
  换成 `74 00`（目标落在 `lock inc` 第一个字节上，本来就不拆）。两者的差必须正好
  是**一条指令 + 一个块**（`st.insns` 不数控制流，所以 4 对 3、块 3 对 2）——
  这条钉子证明被跳过的那个字节真的变成了一条指令和一个块起点，而不只是"没报错"。
- **反例一（同形状、非惰性前缀）**：把 `0xf0` 换成 `0x66`（`66 90` = `xchg ax,ax`）
  必须继续按 `branch target is not an instruction boundary` 拒绝。`0x66` 在本
  模型里改变操作数宽度，去掉它就不是同一条指令了。
- **反例二（解同步）**：`eb 03` 跳进 `48 8b 05 11 22 33 44` 的位移里必须继续
  拒绝。这个形状与正例的唯一区别就是"被跳过的字节是不是惰性前缀"，所以它钉住的
  正是"新规则没有退化成'任何目标都接受'"。
- **惰性证明**：`lock inc [m]` 与 `inc [m]` 发射**逐字节相同的 body**。操作数用
  绝对 `disp32` 形式（rip 相对形式会让"下一条指令"随 `0xf0` 移动，访问地址也就
  变了），无锁那条补一个 `0x90` 让两个程序等长（函数体在末尾物化"最后一条指令
  之后"的客户地址，`ret` 必须落在同一个地址上；`0x90` 自己一个字节都不发）。
  这一条就是拆分合法性的全部理由，所以它被单独钉住。

#### 还拒绝什么、下一道墙

- **块模型的边界检查没有放宽**：它仍然要求每个直接分支目标是本函数的一条指令
  起点，仍然按同一条报文拒绝解同步的解码（两个反例钉住）。放宽的只是"什么样的
  目标算指令起点"——而且只在 `0xf0` 这一段前缀上。
- **`0x66`/`0x67`/`f2`/`f3`/段前缀的跳过仍是拒绝**：它们在模型里有语义。要覆盖
  `rep` 前缀的字符串指令那种"跳进重复形式"的形状，需要的是**重叠指令**
  （`f3 a4` 与 `a4` 长度不同，一个连续数组表达不了），不是这一条规则。
- **下一道墙不在提升期**：`--survey refused=0`，opcode 桶与形状桶都空了。剩下的
  都在**运行期**：这台最小宿主只服务 39 个系统调用号，`uya-agent --version`
  用到的 `readlinkat`/`setrlimit` 刚补上；任何更重的子命令都会先撞宿主的能力面，
  而不是模型的。第二个已知缺口仍是 §9f.11 记的软 MMU 零长度缓冲区
  （`write(fd, buf, 0)`）。
- **AVX 仍是最大的语义墙**：VEX.L=1（YMM）与 EVEX 一律拒绝，与 §9f.10/§9f.11
  相同；uya-agent 的 `--lift-all` 仍跳过 `__wmemchr_evex*` 一族（`skipped`，不是
  `refused`）。

#### 补丁本身

`tools/x64lang/patches/d3-s6f-block-boundaries.patch`：在全新 `/tmp/v6e` 副本上
`patch -p1 -F0` 干净（无 reject、零 offset、零 fuzz），`diff -r src tests docs`
与施工树完全相同，`sh build.sh` 通过。

### 9f.13 超过 512 字节的符号名（`d3-s6g-long-names`，S6g）

补丁是 `tools/x64lang/patches/d3-s6g-long-names.patch`，接在
`d3-s6f-block-boundaries` 之后（本链第 34 片，零 offset、零 fuzz，8 个文件：6 改 2 新）。

#### 墙在哪

§9f.8 把 node 的拒绝抄成 `bad symbol name offset at 0x000000000025832b`，注明"node 有一个
520 字符的 C++ mangled 名，超过 `x64.elf` 的 `NAME_MAX = 512`"，并猜"即使抬了 `NAME_MAX`，
它的 `libcrypto`/`libicu*` 还带 `DT_SYMBOLIC`"。三个细节这一轮才量准：

1. **node 是 strip 过的**：没有 `.symtab`，只有 `.dynsym`（48,982 条，`sh_link = 6`）和
   `.dynstr`（4,104,115 B，文件偏移 `0x1618b8`）。`parse_syms` 的 `full` 路径找不到
   `.symtab` 时退回 `.dynsym`，所以报文写的是 "bad symbol name offset"，而表其实是 dynsym。
2. **`0x25832b` 是 `st_name`**（`.dynstr` 内偏移），不是文件偏移——这正是它难找的原因：
   照着文件偏移去 `xxd 0x25832b` 只会看到另一个名字的尾巴，30 B 就 NUL 了，看上去完全
   无辜。`0x1618b8 + 0x25832b = 0x3b9be3` 才是那个名字，内容是
   `_ZN2v88internal8compiler10turboshaft26DeadCodeEliminationReducerINS2_1…ementsKindContinuationEEENS2_7OpIndexESN_RKT_`，
   **520 B**，全表只有 `dynsym[2576]` 一处引用它。
3. **整个 20 模块闭包最长的符号名是 691 B**，也是 node 自己的
   （`_ZN2v88internal8compiler10turboshaft13SnapshotTableINS2_7OpI…`）；其余 19 个模块最长
   只有 278 B（`libstdc++`）。所以 512 卡住的**不是"极长名字"而是 C++ 模板展开的常规长度**，
   这批模块里只有 node 越线。

#### 审计：三处定长名、一处静默截断、五处看着像但不是

照"每一个定长 512/`NAME_MAX` 都要分类"的要求把 lifter 里所有名字相关的上限过了一遍：

| 位置 | 它其实是什么 | 分类 | 处理 |
|---|---|---|---|
| `src/x64/elf.c6` `NAME_MAX = 512` | **扫描上限**，不是缓冲区：`str_at`/`dynstr_at` 返回指向 `Elf.raw` 的指针，既不拷贝也不截断（"缓冲区"根本不存在） | (b) 上限，随缓冲区长大 | 512 → **4096**；仍是上限（256 MiB 字符串表里没有 NUL 是文件里唯一一处无界读） |
| 同上，超限分支 | 拒绝对了，但报文只有 "bad symbol name offset"，不说是哪一个、多长 | (c) 应按名字+长度拒绝 | `name_too_long()`：`name of 5000 bytes at 0x… is longer than NAME_MAX (4096)`；`parse_syms` 不再把内层理由改写成通用报文 |
| `src/x64/link.c6` `ImportRef.name[LINK_NAME_MAX = 96]` | **真·定长字段**，而且内容是**数据**：`x64.lift` 把它原样发成 `@x64_import_name_<i>`，那是运行期解析的键 | (a) 必须长大 | 改成 owned `char *`（`lk_strdup`，长度精确，`link_release` 释放）；行 128 → 40 B |
| `src/x64/link.c6` `Copy.name[96]` | 同上，但只用来说明"谁拷给谁" | (a) 必须长大 | 改成 borrowed `const char *`（借 `Symbol` 自己的拼写，与 `ExportSym.name` 同构）；行 136 → 48 B |
| `src/x64/link.c6` `lk_copy()` 截断 | 满 `cap - 1` 就静默截断——对**名字**来说这是**改名字**，不是拒绝 | 语义问题 | 符号名路径不再走 `lk_copy`；`lk_strdup` 精确拷贝，OOM 才报错 |
| `src/x64/machine.c6` `MAX_NAME = 96` | **IR 标识符**上限（`Func`/`Fixup`/`DispCase`/`PltHit`/`SkipFunc`/`PlanFunc.name`）；`func_ir_name()` 按 `(module, addr)` 前缀缩短并保证唯一 | 不是数据路径 | **不动**。长大到 4096 是每函数 4 KB，而 node 闭包有六位数个函数，换不来任何可观察差异 |
| `src/x64/link.c6` `Module.name`/`soname`/`needed_names[96]` | 库**文件**名（`libcrypto.so.3`），不是符号名 | 不是本片的对象 | **不动**，`LINK_NAME_MAX` 仍是 96（`x64/link/tests.c6:207` 钉着）。>95 B 的 `DT_NEEDED` 是已登记的剩余缺口 |
| `src/x64/link.c6` `LINK_PATH_MAX = 512` | 路径 | 不是名字 | **不动** |
| `src/x64/wasm/encode.c6` `W_NAME_CAP = 128` | 运行时自己的 helper 名（`_start`、`__w_syscall`、…） | 不是客户符号 | **不动** |
| `src/main.c6` `CACHE_PATH_MAX`/`LICENSE_PATH_MAX` | 路径，本来就是 1024/4096 | 不是名字 | **不动** |

结论：**没有一处缓冲区需要长大**——真正要长大的是两处 `char name[96]` 字段，而它们长大
的办法是把定长数组换成精确长度的堆字符串，于是行还**变小**了；`NAME_MAX` 是唯一需要长大
的**数字**，而它是比较对象、不是容器。

#### 改了什么

- `src/x64/elf.c6`：`NAME_MAX` 512 → 4096（注释写清它是扫描上限、4096 是闭包最长名 691 的
  5.9 倍、最坏情况 `SYM_MAX × 4096 = 256 MiB` 的扫描）；新增 `name_too_long()`（静态
  `char g_name_msg[192]`——`err()` 保存的是指针，不能用栈上的）；`str_at`/`dynstr_at` 的
  超限分支改为按名字+长度拒绝；`parse_syms` 的 catch 保留内层理由。
- `src/x64/link.c6`：`ImportRef.name` → `char *`（owned），`Copy.name` → `const char *`
  （borrowed）。
- `src/x64/link/model.c6`：新增 `lk_strdup()`（精确 `strlen + 1`，`NULL` → `""`，只有 OOM
  才返回 `NULL`），`lk_import_add()` 用它，`link_release()` 逐行释放。
- `src/x64/link/relocs.c6`：`link_copy_plan()` 的 `lk_copy(c->name, …)` → `c->name = name`。

#### 数字（全部 `--backend=direct`）

- **没有一处结构体变大，所以钉值一位不动**：`ImportRef` 128 → 40 B、`Copy` 136 → 48 B，
  `Elf`/`Symbol`/`Section`/`Linker` 逐字节同尺寸。
- **静态钉值**：`/tmp/bb_static --argv busybox,--list --soft-mmu` → `42,215,441` B、sha256
  `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`，与基线构建 `cmp`
  相同；四组（plain `38,923,663` / soft `42,215,441` / `--lift-all` `38,992,925` / 两者
  `42,291,912`）全部逐字节相同。
- **真实对**（alpine:3.22 busybox + 镜像自带 musl，`--lift-all --soft-mmu`）：`echo hello`
  6 B、`--list` 2,031 B；`33,377,179` B / `74047c88…` 与 `33,377,167` B / `ffd99df0…`，
  与基线逐字节相同（`modules=2 relocs=1540 copies=7 plts=7`）。
- **uya-agent**：`95,687,817` B / `be1007db28535bf6fd181fae1e4260a81a897e8870a242a028d1de9987b5eece`，
  与基线逐字节相同；`node tests/direct_host.mjs … --expect-exit 0` → exit 0、stdout
  `uya-agent 1.1.0`（16 B），与原生 `uya-agent --version` 相同。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8`
  → 405 个 applet、`mismatched 0`、`excluded 184`、24.7 s。
- **几何两套**：`node tools/x64-docker-dynamic.test.mjs` 29/29；
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试 0 失败**：elf **20 → 21**、link **53 → 55**（`+2` = 本片两条新用例，`link`
  的 `-test` 会把 `elf` 的那条也注册进来）、`wasm/module` **205 → 206**（同一个导入闭包效应）、
  decode 143、lift 512、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、
  `wasm/alu` 23、`machine` 192、`lower` 454、`ir` 12、`types` 3、`diag` 6、`hash` 5。

#### fixture

- **`tests/fixtures/longname.c`**（新）：四个 `noinline` 函数，名字 511 / 520 / 600 / 691 B
  整（Itanium 形状，`_ZN5c6os8longname{A,B,C,D}12TemplateArgs…E`）。511 是**不回归腿**
  （旧上限装得下它），520 是 node 那个 `.dynstr` 名的长度，600 是"明显越线"，691 是闭包最长。
  每个函数返回参数的**不同**函数（`x+11`/`x+29`/`x+53`/`x+97`），`_start` 四条逐个比对并
  按 `longname_511 ok|BAD` 记账，只有四条全过才 exit 0——**调用落错函数就会打印 `BAD`**，
  所以这条 fixture 证的是"按名字解析到了正确的那一个"，不只是"没报错"。
- **旧构建在它上面根本提不起来**：`/tmp/v6f/build/x64lang longname` →
  `bad symbol name offset at 0x0000000000000019`。这就是它是真回归测试的证据。
- **direct 后端**：`--soft-mmu --stats` → `modules=1 relocs=0 copies=0 plts=0`、
  `data_bytes=499`、`windows=6`；`node tests/direct_host.mjs … --expect-exit 0` → exit 0，
  stdout 与原生**逐字节相同**（四行 `ok`）。
- **`--dump-symbols` 逐字节回读腿**（`tests/run.sh`）：把四个长度逐个拿 lifter 读出的符号名
  与 fixture 自己的拼写比对。截断或退化的读者能过 `d6_case`，过不了这条。
- **`tests/fixtures/longname_dso.c`**（新）：一个 DSO 调用它**没有定义**的 600 B 名字，于是
  `--module` 模式必须发出一条 `@x64_import_name_0`。旧构建在这里的拒绝是
  `bad dynsym name offset at 0x0000000000000014`（同一堵墙的另一侧）；旧 `lk_copy` 即使
  被绕过去也只会留 95 B。现在的 IR 是
  `@x64_import_name_0 = private unnamed_addr constant [601 x i8] c"\5f\5a\4e…\45\00"`，
  `tests/run.sh` 把 `\xx` 转义解回去与 600 B 名字逐字节比（`od -An -v -tx1` 造期望值，
  不靠正则）。

#### 还拒绝什么、下一道墙

node 的 `bad symbol name offset` **消失了**，露出来的下一道墙不是 §9f.8 猜的那条，而是：

1. **`NEEDED_MAX = 16` 但 node 自己要 17 个 `DT_NEEDED`**：`more DT_NEEDED entries than
   NEEDED_MAX at 0x00000000034fa2b0`。`0x34fa2b0` 是 `PT_DYNAMIC` 的 `p_vaddr`
   （`0x34fa1b0`）`+ 0x100`，正好是第 17 项。顺序上主模块先解析，所以它先撞在这里——
   §9f.8 猜的 `DT_SYMBOLIC` 在**库**上，还没轮到。抬这个上限的代价是
   `Module.needed_names[NEEDED_MAX][96]`：16 → 32 是每模块 +1,536 B、`MODULE_MAX = 64`
   总共 +98 KB（`needed[]` 再 +512 B）。**与本片无关，不在这里修。**
2. 翻过 `NEEDED_MAX` 之后才是 **`DT_SYMBOLIC`**：闭包里 5/20 个模块带它
   （`libcrypto`、`libssl`、`libicu{i18n,uc,data}`）——§9f.8 的猜测在这里兑现，只是排第二。
3. **`PT_TLS` 的多模块布局**：node 自己、`libstdc++`、`libgcc_s` 带 `PT_TLS`（§9f.8 记的
   那个"整程序 exit 0 且无输出"的既有缺口）。
4. **版本化符号**：闭包里 16 个模块带 `DT_VERSYM`（只有 musl 与三个 brotli、libcares、
   libnghttp2、libsqlite3、libzstd 不带），"未带版本引用 → 带版本定义"仍报
   `which no module defines`。

#### 补丁本身

`tools/x64lang/patches/d3-s6g-long-names.patch`：在全新 `/tmp/v6f` 副本上
`patch -p1 -F0` 干净（8 个文件全 `patching file`，无 reject、零 offset、零 fuzz），
`sh build.sh` 通过（24,283,874 B / 67,277 符号，与本片施工树的二进制**逐字节相同**），
用它重出静态四组、真实对两件与 uya-agent 全部与基线 `cmp` 相同。

### 9f.14 每模块 `DT_NEEDED` 上限就是模块表容量（`d3-s6h-needed-limit`，S6h）

#### 问题锚点

alpine:3.22 的 `node` 闭包（20 模块、74,911,232 B）在本片之前停在

```
x64lang: /tmp/ga_node/rootfs/usr/bin/node: more DT_NEEDED entries than NEEDED_MAX at 0x00000000034fa2b0
```

`0x34fa2b0` 是 `PT_DYNAMIC` 的 `p_vaddr`（`0x34fa1b0`）`+ 0x100`，正好是第 17 项；
`readelf -dW` 数出 node 主程序**真的**声明 17 个 `NEEDED`。上限 `NEEDED_MAX` 是 16，
所以整个闭包在**解析期**就被拒了——不是链接期、不是提升期，一个模块都还没开始连。

#### 规则：64 不是挑的，是模块表的容量；两个数字绑起来而不是互相信任

一个 `DT_NEEDED` 名字解析成功就**恰好**往 `x64.link` 的定长 `MODULE_MAX` 模块表加一行，
所以一个模块能有用地说出来的依赖不会多于闭包的模块槽位数——更长的列表只能重复它已经
要过的名字。因此 `NEEDED_MAX == MODULE_MAX == 64`，并且这条等式是**构造出来的**，三处：

- **`src/x64/link.c6` 的 `_Static_assert((u32)NEEDED_MAX == (u32)MODULE_MAX)`**：
  漂移就编译不过。断言住在这里是因为 `x64.elf` 只 import `x64.types`/`x64.diag`，
  而 `x64.link` import `x64.elf`——依赖是单向的，只有 linker 一侧同时看得见两个数字。
- **`src/main.c6` 的几何预检**：运行期再查一遍，两个数字都打出来，
  `x64lang: d3: needed geometry disagrees: x64.elf's NEEDED_MAX is %u but x64.link's
  MODULE_MAX is %u`。这是 `W_MAX_MODULES`/`MODULE_MAX` 那条已有的检查的同形状补充，
  防的是"两半来自不同树"的二进制。
- **拒绝报文带数字**：`needed_too_many()`（静态缓冲，因为 `err()` 保留指针，和 S6f 的
  `name_too_long` 同一理由）格式化 `more DT_NEEDED entries than NEEDED_MAX (64)`，
  地址照旧。没有数字的上限报文正是 node 这条拒绝当时不可行动的原因——S6g 给
  `NAME_MAX` 加两个数字是同一个道理。

`NEEDED_MAX` 这个数字本身必须**住在 `x64.elf`**：读者要在 `x64.link` 见到文件之前就
拒掉敌意的 `PT_DYNAMIC`，而且 `x64.elf` 不能 import `x64.link`。所以是"绑定"而不是
"信任"：常量在 elf、断言在 link、预检在 main。

#### 同一条上限的其它挂点（逐个交代，没有一个被漏掉）

- `Dynamic.needed[NEEDED_MAX]`（`src/x64/elf.c6`）与 `Module.needed[NEEDED_MAX]` /
  `Module.needed_names[NEEDED_MAX][LINK_NAME_MAX]`（`src/x64/link.c6`）都**跟着常量走**，
  所以它们只会一起变，不会互相对不上。
- `src/x64/link/model.c6` 的拷贝循环保留 `k < NEEDED_MAX` 子句：它现在**可证**就是数组
  自己的宽度——解析器在越过它之前已经拒绝，所以这个子句永不截断。注释写明了这一点。
- **依赖遍历没有"深度"界要抬**：`src/x64/link/deps.c6` 是在 `queue[MODULE_MAX]` 上做
  BFS，界是模块数，不是深度。`tools/x64-docker-dynamic.mjs:175` 的 `MAX_WALK_DEPTH`
  是 **rootfs 目录**遍历深度（8），与 `DT_NEEDED` 无关，本片没碰（那是 c6os 树的文件）。
- **resolver 一侧没有 per-module 的 `DT_NEEDED` 概念**：`describePlan()` 报的是
  `modules: N/64` 与 `hard limits: 64 modules x 256 MiB per module …`，
  `resolveDynamicModules()` 根本没有 per-module 上限，所以那边不需要动。

#### 代价实测（`sizeof` 探针，不是估算）

| | 之前（`NEEDED_MAX = 16`） | 之后（`64`） |
|---|---:|---:|
| `Module` | 2,408 B | **7,208 B** |
| ├ `needed[NEEDED_MAX]` | 64 B | 256 B |
| └ `needed_names[NEEDED_MAX][96]` | 1,536 B | 6,144 B |
| `Linker`（`Module mods[MODULE_MAX]`） | 160,848 B | **468,048 B** |

即 `MODULE_MAX = 64` 行共 **+307,200 B**（每行 +4,800 B）。§9f.13 给 32 的估算是 ~98 KB
（只算名字数组：+1,536 B/模块 × 64 = 98,304 B；加上 `needed[]` 是 102,400 B），64 是它的
3 倍——这就是"闭包的容量"的价格。另：`Elf.dyn.needed` 每 `Elf` 从 128 B 涨到 512 B
（65 个 `Elf` 多 24,960 B）。**全部是几何，不是产物**：发射的字节没有一个取决于这个上限，
所以下面每个钉住的产物都逐字节不动。

#### fixture：一个模块 17 条 `DT_NEEDED`（fan-out 形状）

`tests/run.sh` 新增 M2 L19。L18（S6b）是**闭包**形状：18 个模块、每个恰好一条
`DT_NEEDED`，所以它**永远碰不到** per-module 上限；本片要的是**扇出**形状——**一个**
模块 17 条，也就是 node 的形状，也是唯一能碰到 per-module 上限的形状。

- 17 个 stub DSO（`libs6h0..16.so`）+ 一个 `-Wl,--no-as-needed` 链接的主程序。
- `readelf -dW | grep -c '(NEEDED)'` == **17**（旧上限装不下的那个数）；
  原生跑 `LD_LIBRARY_PATH` 下 **exit 42**（17 个 stub 每个返回 1，`sum == 17` 才 42，
  少解析一个就 1）。
- 提升：`--lib` × 17 → `modules=18`（主 + 17）、`windows=24`（5 process + 1 scratch +
  18 module）、`plan=18`、`unsupported_insns=0`、**49,349 B** 的 direct 模块；
  `node tests/direct_host.mjs … --expect-exit 42` → exit 42。
- 上限仍然存在，并且**按名字**拒绝：第二个程序 `NEEDED_MAX + 1 = 65` 条 `DT_NEEDED`，
  `--backend=direct` 必须失败且 stderr 里有 `NEEDED_MAX (64)`（实测
  `more DT_NEEDED entries than NEEDED_MAX (64) at 0x0000000000003eb8`），
  **绝不允许静默截断成前 64 条**。

单测两处：

- `src/x64/link/tests.c6` 新增"一个模块 17 条 `DT_NEEDED` 全部保留"：一个 ET_EXEC 主程序
  + 一个 ET_DYN 库，17 个不同的 `libs6h<N>.so` 名字，断言 `nneeded_names == 17` 且按文件
  顺序逐名相等——这是 L18 那条链**到不了**的形状（每个模块只有一条）。
- `src/x64/elf.c6` 的越界腿改成 `NEEDED_MAX + 1` 条（`FK_NEEDED_OVER_N`）并断言报文里
  **有数字**（用 `NEEDED_MAX` 现格式化期望文本，所以这条腿跟着上限走，而不是复述 16）。

#### 还拒绝什么、下一道墙

node 的 `NEEDED_MAX` 拒绝**消失了**。用同一闭包、同一旗标重测，下一道墙是

```
x64lang: /tmp/ga_node/rootfs/usr/bin/node: more relocation entries than RELOC_MAX at 0x0000000003486400
```

`0x3486400` 是 node 的 `DT_RELR` 表展开后的 slot **#8192**（0 基，即第 **8,193** 行），
`parse_relocs()` 在 `relr_decode()` 的**计数遍**撞上它。主程序需要
2,287 条 `DT_RELA` + 1 条 `DT_JMPREL` + **57,529** 条 `DT_RELR` = **59,817** 行，
是 `RELOC_MAX = 8192` 的 **7.3 倍**（`-z pack-relative-relocs` 让 .data 的相对重定位
用位图压缩，解压后行数远大于表本身）。

这**修正了 §9f.13 的排序**：那一节把 `DT_SYMBOLIC` 排在第二，实际上主模块先解析，
`RELOC_MAX` 在它自己的重定位表上就把它拦住了，**任何库的 `PT_DYNAMIC` 都还没被读**。
所以顺序是：`NEEDED_MAX` → **`RELOC_MAX`（本条的发现）** → `DT_SYMBOLIC`（5/20 模块）
→ 多模块 `PT_TLS` → 版本化符号。**与本片无关，不在这里修。**

#### 补丁本身

`tools/x64lang/patches/d3-s6h-needed-limit.patch`：在全新 `/tmp/v6g` 副本上
`patch -p1 -F0` 干净（6 个文件全 `patching file`，无 reject、零 offset、零 fuzz，
`--dry-run` 与实际应用都过），应用后的 6 个文件与施工树**逐字节相同**；
`rm -rf build && sh build.sh` 通过（**25,941,416 B**，sha256
`d965d91b44cb33ef955eedc9650e675cc553d9ccfe8c3e187ad033288402743f`，与施工树的
`build/x64lang` **逐字节相同**），用它重出的静态 `--soft-mmu`（`42,215,441` B /
`43f6c48a…`）、uya-agent（`95,687,817` B / `be1007db…`）与基线相同，node 的下一道墙
也复现成同一行。单测在同一棵应用树上同样是 elf 21 / link 56 / decode 143 /
`wasm/module` 206、0 失败。

### 9f.15 重定位行预算说了两次：每模块 262,144 行、每闭包 1,048,576 行（`d3-s6i-reloc-budget`，S6i）

#### 墙在哪

alpine:3.22 的 `node` 闭包（20 模块、74,911,232 B）在 S6h 之后停在

```
x64lang: /tmp/ga_node/rootfs/usr/bin/node: more relocation entries than RELOC_MAX at 0x0000000003486400
```

`0x3486400` 是 node 的 `DT_RELR` 表展开后的 slot **#8192**（0 基，即第 8,193 行），
`parse_relocs()` 在 `relr_decode()` 的**计数遍**撞上它——一行都还没分配。node 主程序
三张表加起来是 **59,817 行**：

| 表 | 字节 | 行 |
|---|---:|---:|
| `.rela.dyn`（`RELASZ`） | 54,888 | 2,287 |
| `.rela.plt`（`PLTRELSZ`） | 24 | 1 |
| `.relr.dyn`（`RELRSZ`） | 10,632 | **57,529** |
| 合计 | | **59,817** |

是 `RELOC_MAX = 8192` 的 **7.3 倍**；整个闭包是 **111,613 行**（node 59,817、
libcrypto.so.3 24,503、libicui18n 7,869、libicuuc 6,067、libstdc++ 5,683、libssl 3,082、
libsqlite3 2,077，其余 12 个模块凑满剩下的）。

#### 8,192 不是"挑出来的预算"，是行数上限被当成了表大小上限

`Reloc` 是 40 B，而 `parse_relocs()` **按 `nreloc` 精确 `calloc`**（一行不多、一行不
少，没有重定位的模块一个字节都不分配），所以 `RELOC_MAX` 从一开始就是**行数预算**，
只是没人算过它该多大：8,192 行 = 327,680 B，是 D3 S2 写下它时的量级。

问题在于它必须挡住的东西**不是文件大小**。`DT_RELR` 是压缩格式：一个 8 字节字要
么是**一条**地址（1 行），要么是**一张 63 位的位图**（63 行）。于是 1 MiB 的
`.relr.dyn`（131,072 个字）最多展开成 **8,257,536 行 = 330,301,440 B（315 MiB）** 的
`Reloc`。任何"表多大"的上限都看不见这件事，只有行数预算能。node 就是活例子：
10,632 B 的 `.relr.dyn` 解出 57,529 行（5.4 行/字节）。

#### 规则：两个数字，都带名字和数字拒绝；绑定而不是信任

- **`src/x64/elf.c6` 的 `RELOC_MAX = 262144`（每模块）**：有行数的模块最多
  10,485,760 B（10 MiB）`Reloc`，没有的模块 0 B。是 node 的 4.4 倍、旧上限的 32 倍，
  单模块行数占 `IMAGE_MAX` 的 1/25。
- **`src/x64/link.c6` 的 `RELOC_TOTAL_MAX = 1048576`（每闭包）**：40 MiB，在
  `link_add_input()` 里对 `Elf.nreloc` 的**累加和**检查，所以拒绝报文能说出是哪个模块、
  在多少行之上又带进来多少行。`MODULE_MAX × RELOC_MAX` 会是 16,777,216 行 = 640 MiB，
  是 resolver 2 GiB 闭包预算的三分之一**只花在记账上**，所以闭包要自己的数。
- **三处绑定**：`x64/link.c6` 的 `_Static_assert(RELOC_TOTAL_MAX == 4 * RELOC_MAX)`
  （漂移就编译不过）、`src/main.c6` 几何预检里的运行期同一条检查（打两个数字，防"两半
  来自不同树"的二进制）、以及**四个拒绝点全都带数字**（`reloc_too_many()`，静态缓冲，
  因为 `err()` 保留指针）：`DT_RELA + DT_JMPREL` 的声明数、`DT_RELR` 计数遍的行数、
  静态 ET_EXEC 的 `IRELATIVE` 行、以及最后的总数。没有数字的上限报文正是 node 这条拒绝
  当时不可行动的原因——它既没说上限是多少，也没说越了多少。
- **绝不截断**：`DT_RELA` 路径在读第一行之前就按 `DT_RELASZ` 拒（声明了 262,145 行也
  只花一条 `DT_RELASZ` 的读）；`DT_RELR` 路径在**计数遍**拒，所以一张 65,568 B 的表
  声称 262,272 行只花 65 KB，不是 10 MiB。两条都有单测钉住。

#### 同一条上限的其它挂点（逐个交代，没有一个被漏掉）

- `Elf.nreloc` 是 `u32`，262,144（以及任何小于 1,048,576 的闭包和）装得下；
  `src/` 里**没有**任何以 `RELOC_MAX` 为宽度的定长数组——`grep -rn RELOC_MAX src/`
  只到 `x64/elf.c6` 的解析器、它的假镜像构造器和 `x64/link.c6` 的断言，
  `Elf.relocs` 早就是指针（`elf.c6:1578` 按行数分配）。
- `parse_static_irelocs()` **共用**这条上限：静态 ET_EXEC 的 `IRELATIVE` 行进同一张平表，
  所以同一个数字、同一种拒绝形状（站点分开是因为要报的是 `.rela` 段的文件偏移，
  不是 vaddr）。
- 提升侧（`x64/lift/relocs.c6`、`initfini.c6`、`fixups.c6`、`discover.c6`）都是
  `e->relocs[i]`、`i < nreloc`，`Plan.reloc_rows` 是 `calloc(nrelocs)`
  （`x64/lift/relocs.c6:392`），**没有自己要抬的界**；两处只改注释，写清它们同时被
  解析器和闭包预算界住。
- **软 MMU 的窗口行不动，这是对的**：`W_MAX_MODULES`/`WX_MAX_ROWS` 数的是**窗口**
  （每模块一个，加 TLS/heap/mmap/rt/stack），不是重定位行。一个模块的行落在**它自己
  窗口**的线性内存里，所以窗口行数是模块数的函数，和行数无关。20,000 行的 fixture
  就是证据：`modules=2 windows=8`，和 2 行的程序一模一样。
- resolver（`tools/x64-docker-*.mjs`）的界写的是 64 模块 × 256 MiB、2 GiB 总计，
  没有每模块行数，那边不动。

#### 代价（实测，不是估算）

| | 之前（`RELOC_MAX = 8192`） | 之后（262,144 / 1,048,576） |
|---|---:|---:|
| 单模块行上限 | 8,192 行 = 327,680 B | **262,144 行 = 10,485,760 B（10 MiB）** |
| 闭包行预算 | 没有（`MODULE_MAX × RELOC_MAX` = 524,288 行 = 20 MiB，**无检查**） | **1,048,576 行 = 40 MiB，`link_add_input` 检查** |
| 峰值每行 | 88 B（`Reloc` 40 + `PlanReloc` 24 + `WReloc` 24） | 同 |
| 用满闭包预算 | 46,141,952 B（44 MiB，无检查） | **92,274,688 B（88 MiB）+ 14.7 MB wrapper** |

即：最坏情况从"由两个常量相乘隐式界住"变成"由一个被检查的数字界住"，代价是 2 倍记账内存。
实测需求 111,613 行 = 4,464,520 B（4.26 MiB），是闭包预算的 **1/9.4**；最大单模块 59,817 行
是每模块上限的 **1/4.4**。wrapper 每行 14 B 也是实测的（1,000 行差 22,128 B，减掉镜像
自己的 8 B `.data` 与 128 B `DT_RELR` 字）。**全部是几何，不是产物**：下面每个钉住的产物
逐字节不动。

#### fixture：一个模块 20,000 行（RELR 与 RELA 两种形状）+ 闭包越界

`tests/run.sh` 新增 M2 L20。L18/L19 是**模块数**的形状（18 个模块、17 条 `DT_NEEDED`），
本条是**行数**的形状，两者互不覆盖。

- 一个 DSO，20,000 个**互不相同**的指针（`buf + i`），即 20,000 条
  `R_X86_64_RELATIVE` 行，是旧上限的 2.4 倍。两种表形状都跑：
  `-z pack-relative-relocs`（319 个字解出 20,000 行，node 的形状——行数不是文件大小）
  和 `-z nopack-relative-relocs`（20,000 条 `DT_RELA` 行）。工具链发不出 `DT_RELR` 时
  按既有约定 `skip`，不假装通过。
- `readelf -rW` 数出 20,001 行（20,000 + 1 条 PLT）、原生 **exit 42**；
  提升 `relocs=20,002`（DSO 20,000 + 主程序 2）、`plan=2`、`unsupported_insns=0`，
  产物 **449,884 B**（packed）/ **927,237 B**（rela），
  `node tests/direct_host.mjs … --expect-exit 42` → exit 42。
- 那个 42 是**对 20,000 个互不相同的值求和**（`Σ (tab[i] - buf)` 必须等于
  0+1+…+19999），**少应用一行结果就变**——所以这是运行期证明，不是一个计数。
- 闭包预算：**6 个**模块 × 200,000 行 = **1,200,001 行**必须被拒，报文里既有
  `RELOC_TOTAL_MAX (1048576)` 又有 `200000`（实测
  `the closure's relocation rows exceed RELOC_TOTAL_MAX (1048576): 'libs6ibig5.so' brings
  200000 rows on top of 1000000 already linked`）；**同样的 5 个**（1,000,000 行）必须被
  接受，所以这条腿钉的是"线在哪"，不只是"有线"。

单测两处：

- `src/x64/elf.c6` 新增 `fake_reloc_refusal()` 两条腿：`FK_RELOC_MAX`（只靠 `DT_RELASZ`
  声明 262,145 行、没有字节）与 `FK_RELR_MAX`（**真的**用 65,568 B 的表解出 262,272 行，
  在计数遍被拒），断言报文里既有 `RELOC_MAX (262144)` 又有行数与地址。
- `src/x64/link/tests.c6` 新增"闭包的重定位行超过 `RELOC_TOTAL_MAX` 按名字拒绝"：
  5 × 200,000 行被接受，第 6 个被拒且报文带 `RELOC_TOTAL_MAX (1048576)` 与 `1000000`，
  被拒模块**不入表**——这是任何 per-module 上限都抓不到的形状。

#### 还拒绝什么、下一道墙

node 的 `RELOC_MAX` 拒绝**消失了**。用同一闭包、同一旗标重测：

```
x64lang: /tmp/ga_node/rootfs/usr/lib/libcrypto.so.3: DT_SYMBOLIC is not supported (it changes the symbol lookup order)
```

即闭包已经解析过 node（59,817 行）和第二大模块（24,503 行），停在**语义**墙上而不是预算上。
`DT_SYMBOLIC` 是 20 个模块里的 5 个；之后是多模块 `PT_TLS` 布局、版本化符号。
**与本片无关，不在这里修。** 闭包的 plan/lift 数字暂时报不出来（`link_add_input` 就拒了），
所以上面的 111,613 行是 `readelf -rW` 逐模块数出来的；闭包 20 模块 / 74,911,232 B 是
`stat -L` 的和。

#### 补丁本身

`tools/x64lang/patches/d3-s6i-reloc-budget.patch`：在全新 `/tmp/v6h` 副本（`/tmp/v6j`）上
`patch -p1 -F0` 干净（8 个文件全 `patching file`，无 reject、零 offset、零 fuzz，
`--dry-run` 与实际应用都过），应用后的 8 个文件与施工树**逐字节相同**；
`rm -rf build && sh build.sh` 通过（**26,000,864 B**，sha256
`27dd7bf65aeccbbf02405060b343049be9b06b474069b43947fab072caa5ffac`，与施工树的
`build/x64lang` **逐字节相同**），用它重出的静态 `--soft-mmu`（`42,215,441` B /
`43f6c48a…`）、uya-agent（`95,687,817` B / `be1007db…`）、alpine 对
（`33,377,179` / `33,377,167` B）与基线相同，node 的下一道墙也复现成同一行。
单测在同一棵应用树上同样是 elf 21 / link 57 / decode 143 / `wasm/module` 206、0 失败。

### 9f.16 `DT_SYMBOLIC`：链接期建模，运行期那一半按名字拒绝（`d3-s6j-dt-symbolic`，S6j）

#### 问题锚点

§9f.15 结尾把 node 闭包的墙定位到语义上，而不是预算上：

```text
x64lang: /tmp/ga_node/rootfs/usr/lib/libcrypto.so.3: DT_SYMBOLIC is not supported (it changes the symbol lookup order)
```

那条拒绝在 `src/x64/elf.c6:1226`，紧挨着 `DT_TEXTREL`。它写的是实话：标签确实改变
查找序，而当时 `x64.link` 只有“全局作用域序”一种查找。问题在于它把标签当成**表形状**
来对待——`DT_SYMBOLIC` 不是表形状，是一条*哪处定义赢*的规则，而“哪处定义赢”在
这个后端里恰恰是**链接期**就能定死的事：每一条重定位最终都变成一个常量写进工件。
所以“拒绝比静默按全局序解析安全”这句话本身没错，但它拒绝的是一个**可以实现**的东西。

#### 先测清楚标签到底改什么

20 个模块的 node 闭包里恰好 5 个带标签：

| 模块 | 字节 | 动态重定位行 | 其中“命名自己定义”的行 |
|---|---:|---:|---:|
| `/usr/lib/libcrypto.so.3` | 5,002,000 | 156 | **0** |
| `/usr/lib/libssl.so.3` | 847,736 | 603 | **0** |
| `/usr/lib/libicui18n.so.76` | 2,959,616 | 1,836 | **0** |
| `/usr/lib/libicuuc.so.76` | 1,751,040 | 395 | **0** |
| `/usr/lib/libicudata.so.76` | 9,040 | 0 | **0** |

最后一列全是 0 不是巧合：这五个都是 `ld -Bsymbolic` 造的，而 `ld` 的 `-Bsymbolic`
**同时**做两件事——置 `DF_SYMBOLIC`/`DT_SYMBOLIC`，以及把本模块内的引用**静态绑定**。
于是结果里根本没有一条“命名自己定义的动态重定位”留给加载器，规则在链接期就已经
被消化掉了。`readelf -rW libb.so | grep -w foo` 在 plain / `+ -fno-plt` /
`+ -Wl,-z,now` / `+ 未定义数据` 四种组合下都是空。

标签的**另一**半只能靠手工构造才能看见，而这正是必须建模的形状：拿一个**不带**
`-Bsymbolic` 建的 DSO（它保留 `R_X86_64_JUMP_SLOT foo`），再往 `.dynamic` 里一个
多余的 `DT_NULL` 槽写一个 tag 16。原生 glibc 上：

```text
liba: foo()=1                                    # 全局作用域赢家（-la 在前）
不带标签: main foo()=1  call_foo_b()=1           # libb 的引用被抢占
带  标签: main foo()=1  call_foo_b()=2           # libb 的引用绑到自己
```

带标签时 `dlsym(RTLD_DEFAULT,"foo")` **从 libb 内部**发出得到 libb 自己的
`0x…109`，**从 main 发出**得到 liba 的 `0x…0f9`。弱定义也一样：libb 里
`__attribute__((weak)) int foo` 加标签，仍然压过 liba 的强定义（`via_b=2`），
因为自作用域先被搜完，强度比较根本轮不到跨作用域。

还有一条反证：COPY 重定位**不**被标签统一。`main` 有 `shared_var` 的 COPY、
`libb` 带标签且自己也定义 —— `main &shared_var` 拿到 liba 的值 111，
`libb get_b()` 拿到自己的 222。这与 glibc 的 `skip_map = main` 一致，
本片因此不动 `link_copy_plan` 的 `skip` 参数。

#### 于是本片的分界

标签有两个消费者，能不能兑现必须分开回答：

1. **加载器的重定位解析**——“引用方模块先搜自己”。这是链接期决定，
   `x64.link` 就是这里的加载器，**完全可实现**。实现方式刻意复用了已有的路径：
   预载但不在全局作用域的模块本来就走 `[self] + 全局作用域，self 在前`
   （`lk_own_global`），标签只是同一个规则的另一个触发条件。
   `lk_symbol` 里因此只多一个析取项：

   ```c
   if (m->symbolic || !lk_in_scope(lk, mid)) { … lk_own_global … }
   ```

   `Module.symbolic` 在 `link_add_input` 里从 `elf->dyn.has_symbolic` 取一次。
   TLS 引用走 `lk_tls_def → lk_symbol`，PLT 桩走 `reloc_value → lk_symbol`，
   所以两条路自动一致。“先搜自己”不等于“只搜自己”：模块不定义的名字照样落回
   全局作用域，这是那行析取项刻意没有短路的原因。

2. **运行期 `dlsym(RTLD_DEFAULT, name)`**——glibc 按**调用者**所在的作用域解析。
   上面的实测已经证明同一个调用从不同模块发出答案不同。这是一个**调用者相关**的
   查询，而本后端能发布的只是一张 `(name, module)` 排序的平表：IR 链的
   `@x64_sym_*` 由 `wasm/x64_runtime.c::__x64_dlsym` 按序遍历，取第一条匹配，
   也就是**全局作用域赢家**，它没有“谁在问”这个维度。所以这一半**不能**复现，
   本片在 IR 链里**按名字拒绝**，而不是按全局序给出一个错答案。

直连后端则是另一回事，而且这不是辩解：`grep -rn "x64_sym" src/x64/wasm/` 是空的，
直连工件**根本不发布符号表**，也没有 dlsym 蹦床（`lf_runtime_sym` 对未定义的
dlopen 一族按名字拒绝）。因此“调用者相关查询”在直连工件里没有落点——能观测到的
只有“每条重定位绑到哪一处定义”，而那一处正是本片实现的部分。补一句更硬的事实：
目标 libc 是 musl，musl **完全不理 `DF_SYMBOLIC`**（`ldso/dynlink.c` 里只有
`REL_SYMBOLIC`/`REL_USYMBOLIC` 两种重定位类型，没有一处读 `dyn[DT_SYMBOLIC]`），
所以在 alpine 上运行期这一半本来也是惰性的。

具体落在 `src/x64/lift.c6::lf_emit_globals` 的开头——那个函数正是发布 `@x64_sym_*`
的地方，拒绝就放在会答错的表旁边。判定由 `x64.link.link_symbolic_conflict()` 给出：
扫带标签模块的导出，只看 `lf_collect_exports` 会收进表的那一类（`STT_FUNC`/
`STT_OBJECT`、已定义、`GLOBAL`/`WEAK`、`STV_DEFAULT`），对每个名字问一次
`find_global`；命中第一个“自己定义 ≠ 全局赢家”的 (模块, 符号) 就拒绝并点名：

```text
x64lang: <input>: libb.so: DT_SYMBOLIC makes dlsym(RTLD_DEFAULT, "foo") answer with
this module's own definition, but the @x64_sym_* table is caller-blind and answers with
the global-scope winner; that lookup is not reproducible
```

两序答案处处相同时（node 闭包就是这种：五个标签模块的自指行全是 0）这个函数返回 0，
运行期那半边惰性，不拒绝。**其它拒绝原样保留**：多模块 `PT_TLS` 布局与版本化符号
仍是各自的切片（本片没碰 `link_assign_tls` 与 `DT_VERSYM` 匹配）。

#### 夹具：同一名字、两个模块、两种次序给出不同结果

`tests/run.sh` 新增 `M2 L21`，形状就是上面那个原生实验，只是 `-nostdlib` + 裸
syscall 收尾，好让直连工件自己说结果：

```text
liba.so -> int foo(void){return 1;}          # 全局作用域赢家（-la 在前）
libb.so -> int foo(void){return 2;}          # 也定义 foo，且保留 JUMP_SLOT foo
           int call_foo(void){return foo();}
prog    -> _start 退出 foo()*10 + call_foo()
```

`-Bsymbolic` 造不出这个形状（它顺手静态绑定了），所以标签由夹具自己写：从
`readelf -SW` 取 `.dynamic` 的 offset/size，扫 16 字节条目找第一个 tag 为 0 的槽，
`dd` 十六个字节进去（tag 16 + 值 0）。补丁因此不带任何硬编码布局。八条断言：

```text
ok: s6j: libb.so carries 1 dynamic relocation row(s) naming its own foo
ok: s6j: the tagged DSO carries DT_SYMBOLIC and still its dynamic foo row
ok: s6j: untagged, the native program exits 11 (liba wins the global scope)
ok: s6j: tagged, the same program exits 12 (libb searches itself first)
ok: s6j direct/plain: the direct image exits 11, matching native
ok: s6j direct/tagged: the direct image exits 12, matching native
ok: s6j ir/plain: an untagged closure still lifts on the IR chain
ok: s6j ir/tagged: refused by name, pointing at the caller-scoped lookup: <上面那行>
```

直连两条是“工件复现了规则”，IR 两条是“表达不了时说清楚而不是答错”，而且
untagged 依然能提升，证明拒绝的是**标签**不是夹具。单测里同一件事更便宜地钉住：
`link DT_SYMBOLIC：模块先搜自己，再搜全局作用域` 用同一个 `t_world` 夹具，
只翻 `lk.mods[1].symbolic` 就让同一条重定位从 `0x400100` 变成 `0x11000200`；
`link DT_SYMBOLIC：扁平符号表表达不了的那一对` 钉 `link_symbolic_conflict`。
`elf` 的两条腿从“必须拒绝”改成“必须解析并记录 `has_symbolic`”。

#### 验收

- **没有一处结构体变大**：`Module` 只多一个 `bool`，`Elf`/`Symbol`/`Section`/
  `Linker`/`Copy`/`ImportRef` 逐字节同尺寸。所以钉值一位不动：
  `/tmp/bb_static --argv busybox,--list --soft-mmu` → `42,215,441` B / sha256
  `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`；
  四组（plain `38,923,663` / soft `42,215,441` / `--lift-all` `38,992,925` /
  两者 `42,291,912`）与基线构建**逐字节相同**。
- **真实对**（alpine:3.22，`--lift-all --soft-mmu`）：`--list` `33,377,167` B、
  stdout 2,031 B；`echo hello` `33,377,179` B、stdout 6 B；两件都与基线
  **逐字节相同**，`modules=2 relocs=1540 copies=7 plts=7`。
- **uya-agent**：`95,687,817` B / `be1007db28535bf6fd181fae1e4260a81a897e8870a242a028d1de9987b5eece`，
  与基线逐字节相同；`node tests/direct_host.mjs … --expect-exit 0` → exit 0、
  stdout `uya-agent 1.1.0`（16 B）。**注意**：`--argv uya-agent,--version` 是
  这个钉值的一部分，少了它就变成 `95,687,821` B（16 B 的初始栈不同）。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend direct
  --jobs 8` → 405 个 applet 全 byte-identical、`mismatched 0`、`excluded 184`、24.8 s。
- **几何两套**：`node tools/x64-docker-dynamic.test.mjs` 29/29；
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试全 0 失败**：`elf` **20 → 21**、`link` **57 → 59**（`+2` = 本片两条
  新用例；`link -test` 会把 `elf` 的用例也注册进来）、`decode` 143、`lift` 512、
  `wasm/module` 206、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、
  `wasm/flags` 9、`wasm/alu` 23、`machine` 192、`lower` 454、`ir` 12、`types` 3、
  `diag` 6、`hash` 5。

#### node 的**下一道**墙

标签这道墙**确实塌了**：闭包 20 个模块 / 74,911,232 B 现在**全部解析并链接成功**
（`DT_SYMBOLIC` 是这条闭包里最后一个解析期/链接期拒绝）。停下来的地方变成提升扫描：

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: ELF has no executable section to lift
```

`NO_TEXT`（`src/x64/elf.c6:1678`）。**这道墙没有指令地址**，它是整模块属性：闭包里
唯一的元凶是 `libicudata.so.76`（**9,040 B**，就是上表里那个 0 行、0 自指行的
ICU 数据块），它的节只有 `.rodata` 0x40 B、零长的 `.eh_frame`、`.comment`，
**没有 `.text`**。单独提它一行就复现同一条：

```text
x64lang: /tmp/ga_node/rootfs/usr/lib/libicudata.so.76: ELF has no executable section to lift
```

顺带一个应当下一片修的小毛病：报错前缀是**主程序**路径而不是失败的那个模块
（`NO_TEXT` 走 `diag.plain`，不带位置）。闭包因此仍然给不出 `plan=`/`lift=`
数字——它在 `lift` 的第一个模块扫描就返回了，还没进计划阶段。

所以 §9f.15 预测的“之后是多模块 `PT_TLS` 布局、版本化符号”要往后挪一位：
`--lift-all` 下**先把“数据型 DSO 没有代码可提”这件事处理掉**（跳过它的扫描、
仍然映射它的 `.rodata`，它的导出只有数据符号），才轮得到 `PT_TLS` 与版本化。
`libicudata.so.76` 同时带 `DT_SYMBOLIC` 与 `DT_FLAGS: SYMBOLIC BIND_NOW`，
是本片刚解锁的那个模块——解锁之后它立刻换了个理由拒绝，这正是“一道墙塌了、
下一道露出来”的正常形状。

#### 补丁本身

`tools/x64lang/patches/d3-s6j-dt-symbolic.patch`：在全新 `/tmp/v6i` 副本上
`patch -p1 -F0` 干净（**10 个文件**全 `patching file`，无 reject、零 offset、零
fuzz），`rm -rf build && sh build.sh` 通过（**24,255,932 B / 67,581 符号**，sha256
`e9aadadca184eb5aaeb2a5027d29b6c6f034878332b86b2e1fff275c5775806f`，与施工树的
`build/x64lang` **逐字节相同**），用它重出的静态 `--soft-mmu`（`42,215,441` B /
`43f6c48a…`）与 uya-agent（`95,687,817` B / `be1007db…`）与基线相同。
补丁同时更新 `docs/m2-design.md`、`docs/m3-design.md`、`docs/semantics.md` 里
“`DT_SYMBOLIC` 直接拒绝”的那几行——否则文档会与代码互相打脸。

### 9f.17 数据型 DSO：没有代码的模块（`d3-s6k-data-only-dso`，S6k）

#### 问题锚点

§9f.16 把标签那道墙推倒之后，闭包停在一条**模块级属性**上：

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: ELF has no executable section to lift
```

`NO_TEXT`，`src/x64/elf.c6:1678`，位置在 `parse_into()` 里——也就是**解析期**，链接器
还没见过第二个模块。元凶是闭包里唯一的数据型 DSO：

| 模块 | 字节 | `.rodata` | `.text` | `.dynsym` | 唯一定义 |
|---|---:|---:|---|---:|---|
| `/usr/lib/libicudata.so.76` | 9,040 | 0x40 B | **没有** | 2 项 | `icudt76_dat`（`STT_OBJECT`，64 B） |

它的节只有 `.note.gnu.property`、`.note.gnu.build-id`、`.gnu.hash`、`.dynsym`（2 项）、
`.dynstr`、`.rodata`（0x40 B）、**零长** `.eh_frame`、`.dynamic`、`.comment`、
`.shstrtab`。这不是畸形输入，是 ICU 的数据块 DSO：guest 合法地链它，链接期合法地从
它取一个地址，运行期合法地读那 64 字节。

顺带一个 §9f.16 记下的毛病：那行报文的前缀是**主程序**路径。原因是两处叠加——
`parse_into()` 的 `NO_TEXT` 走 `diag.plain()`（不带位置），而 DT_NEEDED 模块的加载
错误在 `x64.link` 的 `lk_try_load()` 里原样上传，最后被 `main.c6` 的
`fail_input(c->input, …)` 冠上主程序路径。**报文点错了模块。**

#### 先回答"它变成什么"，再决定拒什么

拒绝的理由只有一条：没有代码可提。但这条理由要成立，得先问**角色**——同一个
9,040 B 的镜像，在程序里的位置不同，答案不同：

| 角色 | 能不能表示 | 为什么 |
|---|---|---|
| 程序的 `--lib` / DT_NEEDED 成员 | **能** | 它贡献数据、重定位行、符号定义，一行代码都不贡献 |
| `--module` 单独加载的 DSO | **能** | 空代码窗口 + 真数据镜像 + 真导出表（实测 `functions=0 exports=1`） |
| 主程序（进程入口所在模块） | **不能** | `@_start` 必须能跑起来，没有代码就没有入口体 |
| `--program-module` | **不能** | 同一条：它要求入口函数并发射 `@_start` |

所以本片的分界是把"有没有代码"从**解析期的一个错误**改成**提升期的一个角色判定**，
并且只按名字拒绝上表后两行。这样一个数据型模块在程序里到底是什么：**一个代码段为空、
数据镜像为真、符号表为真的模块**——

- **代码段为空**：`text_section()` 返回 NULL，`LiftMod.has_text == 0`，发现阶段不为它
  种任何函数（`lf_sym_in_text` 本来就要求符号落在可执行节里），所以函数表里没有它的行，
  `@x64_m<id>_*` 一个都不发；
- **数据镜像为真**：它的 PT_LOAD 照常映射进自己的窗口（`image_base`/`image_size`
  不变），`.rodata` 的字节、`.dynamic`、`.dynsym`/`.dynstr` 都在；
- **符号表为真**：`link_add_input` 照常收它，`lk_symbol` 照常从它的定义取值，
  `lf_collect_exports` 把 `STT_OBJECT` 的导出发进 `@x64_sym_*`（kind 2）；
- **行仍然可寻址**：它的重定位行照常进 `lf_count_rows`/`lf_reloc_row`，它的地址仍然
  过 `lf_has_abs`，所以一条 `R_X86_64_64`/`RELATIVE` 指到它的 `.rodata` 是合法目标。

`elf.c6` 里 `NO_TEXT = 11` 因此**退役但保留号位**（与 20 号 RELOC_TYPE 同一做法），
后面每个错误码的文档值都不动。`parse_into()` 不再看 `text_section()`，因为**一个文件
看不见自己的角色**；判定搬到两个知道角色的地方，两处都按名字说话：

1. `lf_collect_entry()`（主程序）：
   `<模块名>: no executable section to lift: the process entry must run code, and this
   module has none`；
2. `lf_decode_function()`（不变量：种下了函数就必须有节可解码）：
   `<模块名>: function 0x… lives in a module with no executable section`。

加载侧丢名字的地方在 `lk_try_load()`：DT_NEEDED 模块解析失败时把候选路径 `cand` 补在
报文前面，用独立缓冲 `g_dep_msg`（`ex.msg` 可能本身就指向 `g_msg`，`snprintf` 不能
自拷贝）。于是同一条坏 DSO 从

```text
x64lang: bad/prog: file is smaller than an ELF64 header
```

变成

```text
x64lang: bad/prog: badlibs/libdat.so: file is smaller than an ELF64 header
```

——主程序路径还在（那是 CLI 的前缀），但**理由现在挂在失败模块的路径上**。

#### 夹具：一个没有 `.text` 的 DSO，值从它的 `.rodata` 读回来

`tests/run.sh` 新增 `M2 L22`，形状就是 libicudata，只是能自己跑起来：

```text
libdat.so -> const unsigned long s6k_payload = 42;     没有函数，没有 .text
prog      -> _start 退出  s6k_payload + 1              -> 43
```

两条腿只差 `-fPIC`，也就是只差**哪一条重定位行**把值跨过模块边界：

| 腿 | 行 | 直连 `--stats` | 原生 | 直连工件 |
|---|---|---|---:|---:|
| `prog.copy` | `R_X86_64_COPY`（拷进程序 `.bss`） | `modules=2 relocs=0 copies=1 plts=0` | exit 43 | exit 43 |
| `prog.pic` | `R_X86_64_GLOB_DAT`（直接从 `.rodata` 读） | `modules=2 relocs=1 copies=0 plts=0` | exit 43 | exit 43 |

`modules=2` 说明它**进了程序**而不是被悄悄丢掉，`relocs=1`/`copies=1` 说明那条行
**可寻址**，exit 43 说明那 42 真的从数据型模块的镜像里读了出来——被丢掉的话读 0、退出 1。
九条断言：

```text
ok: s6k: libdat.so carries no .text at all, only its data image
ok: s6k: the legs carry the GLOB_DAT and the COPY row they are about
ok: s6k native/copy: the program reads libdat's data and exits 43
ok: s6k native/pic: the program reads libdat's data and exits 43
ok: s6k direct/copy: the direct image exits 43, matching native
ok: s6k direct/pic: the direct image exits 43, matching native
ok: s6k ir: the IR chain lifts a program with a data-only module
ok: s6k no-text: refused by name, saying why a program is not a module:
    x64lang: build/fixtures/s6k/plain/libdat.so: libdat.so: no executable section to
    lift: the process entry must run code, and this module has none
ok: s6k bad-dso: the reason is attached to the failing module's path:
    x64lang: build/fixtures/s6k/bad/prog: build/fixtures/s6k/badlibs/libdat.so:
    file is smaller than an ELF64 header
```

最后两条是**诊断**的两半，刻意把程序与坏模块放在**不同目录**：主程序路径是 CLI 的
前缀，所以能证明的断言是"理由挂在模块路径上"，而不是"报文里没有程序路径"。
`libicudata` 自己也两条腿都验了：`--backend=ir --module` 给
`functions=0 … exports=1` / `module=libicudata.so.76 exports=1 imports=0 relocs=0
needed=0`，`--program-module` 与裸程序两种写法都按名字拒绝。

单元测试只有一条，在 `elf`：`FK_NO_TEXT` 这个合成镜像把 1 号节从 `.text` 改成
`.rodata`（**没有**可执行节，而不是空的可执行节），断言 `parse_into()` 成功、
`text_section() == NULL`、`.rodata` 仍是 `SHF_ALLOC` 且非 `SHF_EXEC`、`find_symbol`
仍找得到定义、重定位行仍是 6 条（`.rela.dyn` 2 + `.rela.plt` 1 + `DT_RELR` 3）、
`has_dyn`/`nsym`/`ndynsym` 都还在，并且同一构造器的 `FK_VALID` 仍报告一个可执行节。

> 顺带记一个**不属于本片**的既有缺陷：`c6c -test` 的测试注册表是固定的 512 槽
> （`tests/run.sh` 里已经写了这件事），而 `lift` 的 import 闭包注册的是 **192 个
> 不同用例 × 重复 import = 512 行**，于是 `src/x64/lift/tests.c6` 自己的 22 个测试块
> **一个都不跑**（`grep '^PASS' | sed 's/^PASS: //' | sort -u` 数出来是 192 个名字，
> 里面没有 `多模块：…`，也没有 `hello 夹具 …`）。所以本片的两条提升侧断言放在
> `tests/run.sh` 的 L22 里，而不是加进一个不会执行的 `test` 块——加进去只会挤掉
> 别人的槽位。`lift 512` 这个数字因此是**上限**，不是"512 条都跑了"。

#### 验收

- **钉值一位不动**（静态四组与 `/tmp/v6j` **逐字节相同**）：
  `/tmp/bb_static --argv busybox,--list` → `38,923,663` B；`--soft-mmu` →
  **`42,215,441` B / sha256 `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`**；
  `--lift-all` → `38,992,925` B；两者 → `42,291,912` B。
- **真实对**（alpine:3.22，`--lift-all --soft-mmu`）：`--list` **`33,377,167` B**
  （`ffd99df0…`）、stdout 2,031 B；`echo hello` **`33,377,179` B**（`74047c88…`）、
  stdout 6 B；两件都与基线**逐字节相同**，`modules=2 relocs=1540 copies=7 plts=7`。
- **uya-agent**：**`95,687,817` B / `be1007db28535bf6fd181fae1e4260a81a897e8870a242a028d1de9987b5eece`**，
  与基线逐字节相同（`--argv uya-agent,--version --soft-mmu --lift-all`）；
  `node tests/direct_host.mjs … --expect-exit 0 --expect-out` → exit 0、stdout
  `uya-agent 1.1.0` 16 B 逐字节相同。
- **405/405**：`node tools/x64lang-parity.mjs suite --all-applets --backend direct
  --jobs 8` → `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`、
  24.8 s。
- **几何两套**：`node tools/x64-docker-dynamic.test.mjs` → `tests 29 / pass 29 / fail 0`；
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试全 0 失败**：`elf` **21 → 22**、`link` **59 → 60**、`wasm/module`
  **206 → 207**（后两个各 +1 只是因为 `link`/`wasm/module` 的 `-test` 闭包把 `elf`
  的用例也注册进来，不是新用例）；`decode` 143、`lift` 512、`machine` 193、
  `lower` 455、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、
  `wasm/alu` 23、`ir` 12、`types` 3、`diag` 6、`hash` 5。
- **没有让任何结构体变大**：`Elf`/`Symbol`/`Section`/`Module`/`Linker` 逐字节同尺寸
  （`NO_TEXT` 只是退役一个枚举号位），所以上面每个产物钉值才可能一位不动。

#### node 的**下一道**墙

`NO_TEXT` 这道墙**确实塌了**：闭包 20 个模块 / 74,911,232 B 现在**全部解析、链接并
走完 `--dump-symbols`**，`libicudata.so.76` 作为第 20 个模块带着它的 `.rodata`
（0x40 B）和 `icudt76_dat` 出现。停下来的地方变成**提升期的每函数上限**：

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: a function needs more bytes than MAX_INSNS at 0x000000000002216a
```

那个 `0x2216a` 不是地址而是**字节数**（`diag.at_addr` 的槽位），也就是 139,626 B：

| 项 | 值 |
|---|---|
| 符号 | `_ZN2v88internal8compiler13CodeGenerator23AssembleArchInstructionEPNS1_11InstructionE` |
| 地址 | `0x0000000000ad69d0` |
| 大小 | `0x2216a` = 139,626 B |
| 上限 | `MAX_INSNS` = 65,536（`src/x64/machine.c6:46`），即 2.13 倍 |

判定在 `lf_insn_cap()`（`src/x64/lift/discover.c6:907`），它在**计划之前**就跑，所以
node 现在无论带不带 `--lift-all` 都到不了 `plan=`/`lift=`：**闭包报不出计划数字不是
因为数据型模块，而是因为 node 自己的一个 139,626 B 函数**。这不是本片的墙，下一片
（每函数指令预算 / 分块解码）才是。

#### 补丁本身

`tools/x64lang/patches/d3-s6k-data-only-dso.patch`：在全新 `/tmp/v6j` 副本上
`patch -p1 -F0` 干净（**4 个文件**、12 个 hunk，全 `patching file`，无 reject、零
offset、零 fuzz），`sh build.sh` 通过（**24,306,616 B / 67,826 符号**，sha256
`697c7284ab8f668c2b74570be61783646177e0e01aede7dc86f71883c52a4d23`，与施工树的
`build/x64lang` **逐字节相同**；编译器是 `build.sh` 的默认值
`/media/winger/_dde_data/superc/c6c/build/c6c`，用它重编第 37 片的树得到的正是
`e9aadadc…`，所以两个 sha 可比）。比第 37 片的 `24,255,932 B / 67,581 符号` 大
**+50,684 B / +245 符号**，全部来自新加的那一个 `elf` 测试块（测试代码也编进二进制），
不是发射侧变化——四条产物钉值与 `--stats` 的 5 行因此一位不动。碰的 4 个文件是
`src/x64/elf.c6`（退役 `NO_TEXT`、`FK_NO_TEXT` 合成镜像 + 一条用例）、
`src/x64/lift/scan.c6`（两处按名字拒绝）、`src/x64/link/deps.c6`（`lk_try_load` 带
路径）、`tests/run.sh`（M2 L22）。**没有碰解码器、下降表、块模型或 wasm 发射**，
所以这一片是"把一个拒绝改成一次角色判定 + 把报文指向正确的模块"，不是发射改动。

### 9f.18 每函数指令上限就是它的内存：65,536 → 262,144（`d3-s6l-insn-cap`，S6l）

#### 问题锚点

§9f.17 把 `NO_TEXT` 那道墙推倒之后，闭包停在**每函数指令上限**上：

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: a function needs more bytes than MAX_INSNS at 0x000000000002216a
```

判定在 `lf_insn_cap()`（`src/x64/lift/discover.c6`），**在计划之前**就跑，所以 node 无论
带不带 `--lift-all` 都到不了 `plan=`/`lift=`。把 node 的 `.dynsym`（48,982 项、42,526 个
`STT_FUNC`）按 `st_size` 排一遍，**过线的不止一个**：

| 地址 | st_size | 符号 |
|---|---:|---|
| `0xad69d0` | **139,626** | `_ZN2v88internal8compiler13CodeGenerator23AssembleArchInstructionEPNS1_11InstructionE` |
| `0x12cb370` | **87,098** | `_ZN2v88internal15CallDescriptors24InitializeOncePerProcessEv` |
| `0x63f3c0` | **71,040** | `_ZN4node11IsolateData21DeserializePropertiesEPKNS_24IsolateDataSerializeInfoE` |

也就是说旧上限 65,536 卡住的是**一个二进制的三个函数**，不是闭包普遍很大。把整个 20 模块
闭包（72,866 个 `STT_FUNC`）逐模块量一遍，其余 19 个模块最大的函数只有 **14,984**
（`libsimdjson`），第二大的 `libada` 13,196——node 自己那 139,626 是它们最大值的 **9.3 倍**。

旧报文还有两个毛病：`diag.at_addr` 的槽位里装的是**字节数**（`0x2216a` 不是地址，这是
最容易读错的一处），而且既不说模块也不说符号，只能靠人工把整张符号表排一遍才找得到。

#### 三条路，为什么选"抬上限"

任务给了三个方向，这里按代价和诚实度逐个回答：

1. **"按需分配"其实已经是现状，不是待办项。** `lf_insn_cap()` 从来不用 `MAX_INSNS` 去
   分配：它扫全程序的 `STT_FUNC`，取**最大的 `st_size`** 作为 `insn_cap`，三个数组各
   `calloc(insn_cap, …)` 一次，然后一个函数一个函数地复用（一次只解码一个函数）。所以
   一个 2,000 条指令的函数**本来就不为** 139,626 付钱。实测的四棵树：

   | 输入 | 最大函数 | `insn_cap` 从哪来 | 解码数组实际大小 |
   |---|---:|---|---:|
   | `/tmp/bb_static`（无 `.symtab`） | — | `LF_SYNTH_MAX_BYTES` 地板 | 16,384 槽 = **5,046,272 B** |
   | alpine:3.22 `busybox`（无 `.symtab`） | — | 同上 | 16,384 槽 = **5,046,272 B** |
   | `uya-agent`（有 `.symtab`，10,334 个 `STT_FUNC`） | 33,883 | 它自己最大的函数 | 33,883 槽 = **10,435,964 B** |
   | `node`（无 `.symtab`，`.dynsym` 有尺寸） | 139,626 | 它自己最大的函数 | 139,626 槽 = **43,004,808 B** |

   静态 busybox 付的是 4.8 MiB 而不是旧上限的 20.2 MiB，这正是"按需"的证据。
2. **"分块/切块"不是改上限，是换数据结构。** 块模型要求每个直接分支目标是**本函数**的
   一条指令起点（`lf_mark_leaders`，S6f 刚把"什么样的目标算指令起点"这条规则收紧到
   `0xf0` 前缀这一种惰性前缀上），而相对 32 位跳表（`lf_seed_rel32_tables`）和 setjmp
   续点（S5f2）又指向函数内的**任意**地址。把函数切成块，要么需要一张"地址→块"的映射
   （新结构、新不变量、新拒绝面），要么放弃上面那条边界检查。为一个 139,626 B 的函数
   引入这种结构不划算，而且它**不会**让上限变成真的界——它只是把界换个地方。
3. **抬上限**：代价可以精确说出（见下），对现有产物**零**影响，而且不改变任何语义。

#### 上限取多少：262,144 是推出来的

139,626 是**任何真实输入里最大的一个函数**；2^17 = 131,072 **仍然拒绝它**，所以 2^18 =
**262,144** 是最小的 2 的幂，1.88 倍余量。不取 2^19 = 524,288 的理由是内存：一个槽
**308 B**（下段），2^19 槽就是 161 MiB，那是为了 3.75 倍余量付双倍内存。

一个槽的 308 B 是**量出来的**，不是算出来的：`Insn` **192** + `leaders` 的
`sizeof(bool)` **4** + `Fixup` **112**。中间那一项是 4 而不是 1，因为 c6c 的 `bool` 是
int，而 `leaders` 也是 `calloc(insn_cap, sizeof(bool))`——手写"192+1+112 = 305"会在编译期
被 `sizeof` 和打回。上限处 262,144 × 308 = **80,740,352 B ≈ 77 MiB**，node 实际
139,626 × 308 = **43,004,808 B ≈ 41 MiB**，旧上限处是 20,185,088 B。三者都是**每程序
一次**的临时分配，且**只有真有那么大函数的程序才付**。

#### 改了什么：一个数、四条编译期断言、一条报文、一条运行期几何检查

- **`src/x64/machine.c6`**：`MAX_INSNS` 65,536 → **262,144**；新增
  `INSN_SLOT_BYTES = 308` 与 `DECODE_ARRAYS_MAX = 80 MiB`；两条 `_Static_assert`
  （`INSN_SLOT_BYTES == sizeof(Insn) + sizeof(bool) + sizeof(Fixup)`，以及
  `MAX_INSNS * INSN_SLOT_BYTES <= DECODE_ARRAYS_MAX`）。断言放在 `Fixup`/`Insn` 定义
  **之后**——`sizeof` 一个不完整类型不是数字。`Lifter.insn_cap` 的注释写清"每个消费者读
  的是这个字段，不是 `MAX_INSNS`"。
- **`src/x64/lift/discover.c6`**：`lf_insn_cap()` 记住产生 `max` 的那个 body（模块名、
  符号名、**guest 地址** = `base + (st_value - image_base)`，与 `lf_decode_function` 和
  运行期 trap 用的是同一个坐标系），超限时按名字拒绝。
- **`src/x64/lift/driver.c6`**：两条 `_Static_assert`——`LF_SYNTH_MAX_BYTES`（16,384）与
  `LF_SEED_CAP_BYTES`（8,192）必须 ≤ `MAX_INSNS`。这两个是 `lf_insn_cap` 会给 stripped
  模块套的**地板**：地板高过天花板，**每个 stripped 镜像**（busybox、musl、uya-agent
  全是）都会被拒。所以这条漂移必须是编译失败，而不是在真二进制上撞出来的墙。
- **`src/main.c6`**：`--backend=direct` 的几何检查块里再加一条，带三个数字
  （`INSN_SLOT_BYTES`、`sizeof` 之和、`MAX_INSNS × INSN_SLOT_BYTES` 与
  `DECODE_ARRAYS_MAX`），和 `W_MAX_MODULES`/`MODULE_MAX`、`NEEDED_MAX`/`MODULE_MAX`、
  `RELOC_TOTAL_MAX`/`RELOC_MAX` 同一套写法：跨树二进制的运行期一半。
- **`tests/run.sh`**：M2 L23（下一节）。

**没有动解码器、下降表、块模型或 wasm 发射，也没有让任何结构体变大**，所以每个产物钉值
逐字节不动。报文前后：

```text
-a function needs more bytes than MAX_INSNS at 0x000000000002216a      (旧: 字节数装在地址槽, 不点名)
+a function of 263749 bytes is over MAX_INSNS (262144) at 0x0000000000401000: check
+libs6l.so: a function of 263749 bytes is over MAX_INSNS (262144) at 0x0000000011001000: check
```

第二行是肇事者不在主程序时的形状（S6k 那条"报文点对模块"的规则：CLI 已经冠了主程序
路径，所以主程序不再重复自己的名字）。

#### 夹具：一个比旧上限大的函数必须**跑**起来，比新上限大的必须**按名字拒绝**

`tests/run.sh` 新增 `M2 L23`，六条断言。正例是一个**直筒**函数：

```text
check:  xorl %eax,%eax ; addq $1,%rax ; addq $2,%rax ; … ; addq $20000,%rax
        cmpq $200010000,%rax ; movl $1,%eax ; jne 1f ; movl $42,%eax ; 1: ret
```

`st_size = 0x1d3d7` = **119,767 B**（旧上限的 1.83 倍、新上限的 0.46 倍）。20,000 个
**互不相同**的加数，所以和是编译期常量 200,010,000，guest 自己那条 `cmpq` 就是"20,000 条
指令一条都没丢"的证明——丢一条或重一条都会改和。这是 M2 L20 的 sum-over-distinct-slots
手法用在指令而不是重定位行上。

| 断言 | 观测 |
|---|---|
| 夹具真的过线 | `check` 是 119,767 B，超过旧上限 65,536 |
| 原生参考 | 退出 **42** |
| 直连计划/下降 | `plan=2 direct_functions=2 direct_insns=20009`（`direct_insns` ≥ 20,000） |
| 直连**跑起来** | `node tests/direct_host.mjs … --expect-exit 42` → exit 42（工件 495,959 B） |
| 超过新上限仍按名字拒绝 | `a function of 263749 bytes is over MAX_INSNS (262144) at 0x0000000000401000: check` |
| 上限与夹具不漂移 | 从拒绝报文里把 `(262144)` **读回来**，断言 `119,767 < 262,144 < 263,749` |

最后一条是本片的钉子：上限**不写死在测试里**，而是从二进制自己的报文读回来再与两个夹具
比。抬高上限越过 `over`、或压低到 `big` 之下，这条立刻红。同一棵树在补丁前的
`/tmp/v6k` 上对同一个 `big` 夹具报的正是旧报文
（`a function needs more bytes than MAX_INSNS at 0x000000000001d3d7`），所以这条腿确实
是"墙前 vs 墙后"的对比，不是新增功能的自我介绍。

#### 验收

- **钉值一位不动**（静态四组与 `/tmp/v6k` **逐字节相同**）：
  `/tmp/bb_static --argv busybox,--list` → `38,923,663` B；`--soft-mmu` →
  **`42,215,441` B / sha256 `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631`**；
  `--lift-all` → `38,992,925` B；两者 → `42,291,912` B。
- **真实对**（alpine:3.22，`--lift-all --soft-mmu`）：`echo hello` **`33,377,179` B**
  （`74047c88…`）、stdout 6 B；`--list` **`33,377,167` B**（`ffd99df0…`）、stdout
  2,031 B；两件都与基线**逐字节相同**，`modules=2 relocs=1540 copies=7 plts=7`。
  `--survey` 仍是 `reachable=4159 plan=4192 direct_functions=4192 direct_insns=231740
  refused=0 unsupported_insns=0`。
- **uya-agent**：**`95,687,817` B / `be1007db28535bf6fd181fae1e4260a81a897e8870a242a028d1de9987b5eece`**，
  与基线逐字节相同（`--argv uya-agent,--version --soft-mmu --lift-all`）；
  `node tests/direct_host.mjs … --expect-exit 0` → exit 0、stdout `uya-agent 1.1.0`
  16 B，与原生 `uya-agent --version` 逐字节相同。
- **405/405**：`X64LANG_BIN=<本片构建> node tools/x64lang-parity.mjs suite --all-applets
  --backend direct --jobs 8` → `applets 405, cases 405, byte-identical 405, mismatched 0,
  excluded 184`、25.4 s。工具按 stamp 重出的 `build/parity/guest.wasm` 是
  **42,291,892 B / `c15aed6b38b5da03009b4b67d2b6e5c09093ff02e8d0f6459da2c2d3d0fa8b0c`**，
  与用未打本片的 `/tmp/v6k` 重出的同一份 **`cmp` 相同**。
- **几何两套**：`node tools/x64-docker-dynamic.test.mjs` → `tests 29 / pass 29 / fail 0`；
  `node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks`。
- **单元测试 16 个套件全 0 失败，计数一位不动**：decode 143、`wasm/module` 207、link 60、
  elf 22、lift 512、machine 193、lower 455、`wasm/lower` 4、`wasm/blocks` 13、
  `wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23、ir 12、types 3、diag 6、hash 5。
  **本片没有加任何 `test` 块**——理由同 §9f.17：`lift` 的注册表是固定 512 槽且已满，
  加进去只会挤掉别人的槽位，所以提升侧断言都在 L23 里。

#### node 的**下一道**墙：不是上限，是"没有 `.symtab` 的模块没有函数边界"

`MAX_INSNS` 这道墙**确实塌了**：node 不再有任何 `MAX_INSNS` 拒绝。停下来的地方变成

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: node: synthesized seed sub_00000000105d0a20
  at 0x00000000005d0a20 in .text runs past its decode cap 0x00000000005d2a20 [66 0f ef c9 48 8d bd 00]
```

| 项 | 值 |
|---|---|
| 种子 | `sub_00000000105d0a20`（guest `0x105d0a20`），`st_value` **`0x5d0a20`** |
| 判定 | `lf_synth_bounds`（`src/x64/lift/discover.c6`），界是 `LF_SEED_CAP_BYTES` |
| 上限 | **8,192**（`src/x64/lift/driver.c6:47`）；decode cap `0x5d2a20` = `0x5d0a20 + 0x2000` |
| 上方最近的 dynsym 符号 | `main` @ `0x5d6500`，差 **23,264 B** |

那个地址**真的是一个函数入口**，不是被误认成代码的数据：

```text
55                 push %rbp
48 89 e5           mov %rsp,%rbp
41 57 41 56 41 55 41 54 53   push %r15, %r14, %r13, %r12, %rbx
4c 8d 9c 24 00 a0 ff ff      lea -0x6000(%rsp),%r11
48 81 ec 00 10 00 00         sub $0x1000,%rsp
48 83 0c 24 00               orq $0x0,(%rsp)      <- 栈探针
4c 39 dc / 75 ef             cmp %r11,%rsp ; jne
48 81 ec c8 05 00 00         sub $0x5c8,%rsp
```

原因很清楚：node **没有 `.symtab`**，所以它的函数**全是合成的**，而合成的走查被两道界
卡住——`LF_SEED_CAP_BYTES`（8,192 字节）和 `LF_SEED_CAP_INSNS`（2,048 条指令）。把前者
临时抬到 65,536 做一次探针（**只在 `/tmp/ch38peek` 里，不在本补丁里**），撞的是后者：

```text
node: synthesized seed sub_00000000105d0a20 at 0x00000000005d0a20 in .text has no ret/hlt/jmp
  terminator within 2048 instructions (decode cap 0x00000000005d6500); refusing to guess its size
```

所以**下一片的正确解法不是再抬一个数**：这两个界存在的理由是"别走进下一个函数或数据里"，
而它们的替代品（"最近的符号"）在一个 stripped 模块里根本不存在——node 的 `.text` 是
27,971,584 B 而 `.dynsym` 只有 47,397 个函数，绝大多数函数**一个符号都没有**（顺带：
`.dynsym` 里有 **89** 个函数的 `st_size > 8,192`，所以这也不是孤例）。要给"没有 `.symtab`
的模块"一条函数边界规则（用 `.dynsym` 当稀疏骨架、或者用栈帧/探针/`endbr64` 这类形状
信号），才轮到计划。**因此本片之后 node 仍然报不出 `plan=`/`lift=`**，而闭包本身现在
已经完整解析、链接、走完 `--dump-symbols`（20 个模块 / 74,911,232 B）。

#### 补丁本身

`tools/x64lang/patches/d3-s6l-insn-cap.patch`：在全新 `/tmp/v6k` 副本上
`patch -p1 -F0` 干净（**5 个文件**、10 个 hunk——`src/x64/machine.c6` 3、
`src/x64/lift/discover.c6` 3、`src/x64/lift/driver.c6` 2、`src/main.c6` 1、
`tests/run.sh` 1；+350 / −18 行，全 `patching file`，无 reject、零 offset、零 fuzz），
`sh build.sh` 通过（**24,309,133 B / 67,836 符号**，sha256
`c69e4058552d6e583602c1ad61f9aca788c342e226681df6258222730870d404`，与施工树的
`build/x64lang` **逐字节相同**），`diff -r src` 与 `diff tests/run.sh` 与施工树完全相同，
用它重出的三个钉值（静态 soft-mmu、真实对、uya-agent）与施工树**逐字节相同**。比第 38 片的
`24,306,616 B / 67,826 符号` 大 **+2,517 B / +10 符号**，全部来自新报文的两条 `snprintf`
分支、`main.c6` 的运行期几何检查和 L23 的注释，不是发射侧变化——所以四条产物钉值与
`--stats` 的 5 行一位不动。

### 9f.19 零长度缓冲区不需要映射地址（`d3-s6m-zero-length`，S6m）

#### 墙在哪

`--soft-mmu` 下，任何**长度为零的缓冲区参数**都翻译不了：

```text
$ build/x64lang tests/fixtures/s6m_zlen --backend=direct --soft-mmu -o z.wasm
$ node tests/direct_host.mjs z.wasm --expect-exit 0
x64lang: bad guest address 0x00000000deadbeef width 0     -> exit 134
```

这条缺陷在 §9f.11 里被**完整记下过**，连"不修"的账都写清了：*"修它会改动**所有**软模式
模块的字节、直接破坏本节的逐字节钉值，所以只在 `tests/fixtures/miscdirect*.c` 里绕开
（每个 `put` 至少写 1 字节）并记在这里"*。那一段还写了另一半欠条：IR 链的
`rdtsc.c`/`rdssp.c`/`incssp.c` **正因为结尾那次零长度 flush 而不能搬到 direct 后端当腿**
（三个夹具末尾都调 `oflush()`，而 `oflush` 是 `write(1, obuf, olen)`，此时 `olen == 0`；
`obuf` 就在 `.bss` 里，`0x403040`，所以被拒的确实不是"没映射"）。这一片就是把那张欠条**结清
并重出**——重出的代价一行没少：`__w_xlate` 在函数索引 5，全部 guest body 都排在它后面，
所以每一个软模式产物的 sha 都变了。

两件事要先说清楚，因为它们决定"修在哪一层"：

1. **被拒的不是"没映射的指针"，是"零长度"。** 上面那次复现用的 `0xdeadbeef` 不在任何窗口里，
   但 `rdtsc.c` 那次报的是 `0x0000000000403040`——它就在 image 行里，照样被拒。旧的接受规则
   第一项是 `width > 0`，所以**任何** `count == 0` 的缓冲区参数都变成 trap，与地址无关。
2. **调用方是客户机，不是编译器。** 宽度不是提升期的常量：`read`/`write` 的 count 在 `rdx`
   里，`getrandom` 的在 `rsi` 里，`__w_syscall` 编排时只能把那个寄存器原样传下去
   （`wm_syscall_xlate`，`src/x64/wasm/module.c6`）。

#### 修在哪一层：`__w_xlate` 的宽度处理，不是 syscall 编排

两个候选，选第一个，理由四条：

- **规则本身是关于字节的，而 0 个字节对任何地址都成立。** `__w_xlate` 说的是"这 `width` 个
  字节必须整个落在同一个窗口里"。`width == 0` 时这句话是**空真**（vacuously true），包括
  一个窗口都没有的地址。`width > 0` 不是 ABI 的一部分，它是一条"调用者不会传 0"的**内部
  假设**；这里的调用者是客户机，而 Linux 明确允许 `count == 0` 配任意指针。所以错的是规则，
  不是调用者。
- **一处规则、一处实现。** `__w_xlate` 是这个后端里唯一回答"这些字节在哪"的函数：inline
  快路径（编译期宽度 1/2/4/8/10/16/28/512）、syscall 编排（运行时宽度）、以及任何将来的
  动态宽度调用方都从它继承同一条规则。修在编排层会把**原语**留在"拒绝一个合法访问"的状态，
  下一个动态宽度调用方（`writev` 的 iovec 数组、新加的系统调用号）会重新踩到它。
- **编排层在提升期判定不了。** 宽度是客户机寄存器里的值，所以修在 `wm_syscall_xlate` 就得给
  `WM_SYS_PTR` 的 **31 行**每行发一份同样的 `if (len == 0)`——31 份同样的规则，可以各自漂移，
  而且每一份还得各自选一个"零长度时传什么"。
- **零宽度的答案必须是宿主也接受的值。** 两种宿主都有自己的地址检查：页面侧
  （`web/x64-alpine/web/adapter.mjs` 的 `_directOffset`）要求参数是**落在某一行里**的客户地址，
  `tests/direct_host.mjs` 的 `read()` 要求它是 `<= byteLength` 的线性偏移。所以零宽度的答案
  取 `win_low`——表的**最低客户基址**，也就是 scratch 行的 base（`wm_layout` 显式拒绝让别的行
  占最低位）。它是唯一**同时**满足两种宿主的值；而它不可观测：消费方的长度是 0，那 0 个字节
  永远不会被读或写。**不发窗口查找、不写 `WG_CUR_*` 缓存、不可能触发诊断。**

IR 链的对照正好说明"层"这件事：`wasm/x64_runtime.c` 的 `sys_read`/`sys_write` 在
`count == 0` 直接返回 0（`if (count == 0) return 0;`，在 `x64_check_range` 之前），
`@x64_check_range` 也有 `len == 0` 的早退——因为**IR 运行时自己就是 syscall 层**，它有能力
"根本不打给宿主"。direct 后端没有这一层：`__w_syscall` 只把号转发给宿主的 `linux.syscall`，
它唯一能做的是"给宿主一个宿主会接受的值"，所以规则落在翻译原语上。两边的**语义**是同一句：
零长度传输既不验证、也不翻译、也不需要映射。

#### 改了什么：一个字段、一个早退、一项删掉的规则

- **`src/x64/wasm/lower.c6`**：`WLower.win_low`（新字段，`wl_init` 清零）；
  `wl_emit_xlate` 的 body 开头 `if (width == 0) return win_low;`；接受规则**删掉**
  `width > 0` 这一项（早退使 `width >= 1` 成为搜索的不变量；留着它就是一段永不执行的代码，
  而且作为**规则**它是错的）；`wl_soft_xlate_tmp` 与 `wl_emit_xlate` 的头部注释按新规则改写。
- **`src/x64/wasm/module.c6`**：`l.win_low = mem.nwin != 0 ? mem.win[0].base : 0`（紧挨
  `l.win_count`，`wm_layout` 已经保证 row 0 是 scratch 行）；`wm_syscall_xlate` 的注释写明
  "运行时宽度可能是 0，规则在 `__w_xlate` 里"。
- **没有动**解码器、下降表、块模型、内存布局、`--stats` 的任何一行，也**没有动宿主**
  （`web/**` 的代码一行没改；顺手只改了 `web/x64-alpine/image/build-agent-image.mjs` 里那句
  钉值注释 `95,687,817` → `96,571,793`、`~91 MiB` → `~92 MiB`，因为它编码的就是下表那一行）。

#### 发射形状：3,952 个 body 里只有一个变了，+4 B

用 code section 逐 body 比对（静态 `--lift-all --soft-mmu` 产物，基线 vs 本片）：

```text
functions 3952 3952
body #3: 177 -> 181 (+4)          # = func 5 = __w_xlate; 前 3 个 import 占 0..2
bodies with a size change: 1
code section end: 41996134 -> 41996138
```

（body 序号从 1 数，函数索引从 0 数：3 个 import 函数占 0..2，所以定义体 #1 是索引 3
`__w_syscall`、#2 是 4 `__w_flags`、#3 是 5 `__w_xlate`——name 段里那三行就是这么对上的。）
文件级同一件事：前缀 **11,944 B** 逐字节相同、后缀 **42,278,784 B** 逐字节相同（后者相对
`+4` 位移，也就是纯插入），中间 **1,184 → 1,188 B** = code 段的 size LEB
（`41,984,186 → 41,984,190`）+ `__w_syscall`/`__w_flags` 两个不动的 body + 变长的
`__w_xlate`。所以每个软模式产物恰好 **+4 B**（一个模块只有一个
`__w_xlate`），而**非软模式产物一位不动**（`wl_emit_xlate` 在 `!soft_mmu` 时早退，
`win_low` 不进任何发射路径）——静态 `plain` 与 `--lift-all` 两组的字节与 sha 前后完全相同，
这就是本片边界的最强证据。

#### 钉值移动（old → new）

**所有软模式产物都动了，这是本片的预期结果，不是回归**；非软模式与所有 stdout 一位不动。

| 项 | old | new |
|---|---|---|
| 静态 `/tmp/bb_static --argv busybox,--list` | `38,923,663` / `48fc7a51…` | **同**（逐字节相同） |
| 静态 `--soft-mmu` | `42,215,441` / `43f6c48a6fed283f89768528181c0bc7e06fd46bf43978cf114a86f66e94f631` | **`42,215,445`** / `113cb63655ed990c4a664ba5dfca72ebb31c3823e44eb971abecca4fea2efbc4`（+4） |
| 静态 `--lift-all` | `38,992,925` / `462d894a…` | **同**（逐字节相同） |
| 静态 `--lift-all --soft-mmu` | `42,291,912` / `168a9796…` | **`42,291,916`** / `026b7f243f5718ec3790ea46759bc3ed02e5072a069e89c1eb95ff633bcfd239`（+4） |
| 真实对 `echo hello`（alpine:3.22，`--lift-all --soft-mmu`） | `33,377,179` / `74047c88…` | **`33,377,183`** / `4fda977111ea0cb5eb417667e4bc51abbeb5e80dab90b1015e04322e4f77d598`；stdout **6 B 不变**（`cmp` 与基线输出相同） |
| 真实对 `--list` | `33,377,167` / `ffd99df0…` | **`33,377,171`** / `03241f3a16310043f2682aa46568f6091fdaadf35e9f070707663cd6f17e6eda`；stdout **2,031 B 不变** |
| parity 工具重出的 `build/parity/guest.wasm` | `42,291,892` / `c15aed6b38b5da03009b4b67d2b6e5c09093ff02e8d0f6459da2c2d3d0fa8b0c` | **`42,291,896`** / `f81a8fd4aad4189df6e610467942147c16d59400a5147edcf70de294cc4a8f51`（+4，形状与静态那条**完全相同**：前缀 11,944 B 同、中间 1,184 → 1,188 B、后缀相对 `+4` 位移） |
| uya-agent | `95,687,817` / `be1007db…` | **`96,571,793`** / `7f6111d1f1fe339f7d0daf479a85f1b93bc0fff9a630f977e47252b4eb2acade`——见下面的注 |

**uya-agent 那个数要分两笔读，因为它动了两次。** 本片自己的贡献是 **+4 B**（与其它软模式
产物一致）：用**同一个** `~/.local/bin/uya-agent` ELF（`8,004,784 B` /
`7ad1a05e69b49962e37adb2884a2f1591a6104d11f193e2870b2613c8510a82b`）在**未打本片**的
`/tmp/v6k` 上重出是 `96,571,789 B / e368c860…`，本片后是 `96,571,793 B / 7f6111d1…`。
另外的 **+883,972 B** 不是补丁：那个 ELF 本身在今天 06:43 被换过（旧 ELF 已不在盘上，
`~/.local/bin`、`/tmp/c6os-agent-image/*/rootfs`、docker snapshot 里的每一份现在都是同一个
`7ad1a05e…`），所以 §3 里 `95,687,817 / be1007db…` 那一版**从当前输入重不出来**——旧产物
`/tmp/ch38probe/ua.wasm` 仍在，`node tests/direct_host.mjs … --expect-exit 0` → exit 0、
stdout `uya-agent 1.1.0` 16 B，可以证明那一版本身是好的。新旧两个产物**输出逐字节相同**：
`uya-agent 1.1.0`、16 B、exit 0。

#### 夹具与验收：零长度成功，一字节仍然 trap

`tests/fixtures/s6m_zlen.c` 与 `tests/fixtures/s6m_ztrap.c`，同一个指针 `0xdeadbeef`
（不在任何窗口里：scratch `0x100`、image `0x400000`、heap `0x4000000`、rt `0x6000000`、
mmap `0x80000000`、stack `0x7fffff010000`）：

| 断言 | 观测 |
|---|---|
| `s6m_zlen` 原生 | exit 0、stdout `zlen ok\n` |
| `s6m_zlen` 直连（`--soft-mmu`） | **exit 0**、stdout 与原生**逐字节相同**（`--expect-out` 比对） |
| `s6m_ztrap` 原生 | exit 0（`write(1,buf,1)` 返回 `-EFAULT`，夹具自己记录） |
| `s6m_ztrap` 直连 | **exit 134**、stderr `x64lang: bad guest address 0x00000000deadbeef width 1` |
| 同一条腿在**未打本片**的树上 | `s6m_zlen` → `bad guest address 0x00000000deadbeef width 0`（exit 134，BAD）；`s6m_ztrap` 与今天**完全相同**（exit 134 / width 1，ok） |
| IR 链三条腿（`rdtsc.c`、`rdssp.c`、`incssp.c`）当 direct 腿 | 三条**都能跑**：`rdtsc` 与原生 stdout 逐字节相同（`mono/small/dhi/dlo/edxw` 全 1）、`rdssp` 4 条记录、`incssp` 5 条记录，全部 exit 0；在未打本片的树上三条都是 `width 0` → exit 134 |
| `--stats` 形状 | 静态 `windows=7 mem_pages=484 mem_bytes=31719424`、真实对 `windows=8 mem_pages=489 mem_bytes=32047104`、uya-agent `windows=7 mem_pages=612 mem_bytes=40108032`、夹具 `windows=6 mem_pages=451`——**四组前后一位不动**，只有 `bytes=` 随产物 +4 走 |
| 405/405 | `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`，26.3 s（guest 42,291,896 B） |
| 几何两套 | `node tools/x64-docker-dynamic.test.mjs` → 29/29；`node tools/x64-docker-guest-dynamic.test.mjs` → `PASS 130 checks` |
| 单元测试 10 个套件 | decode 143、lift 512、link 60、elf 22、`wasm/module` 207、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23，全 0 失败。**本片没有加 `test` 块**——理由同 §9f.17/§9f.18（`lift` 的 512 槽注册表已满），所以两条断言都在 `tests/run.sh` 的 D6 腿里 |

#### 还拒绝什么

- **一字节到未映射地址**：仍然 exit 134、`width 1`，与今天逐字节相同（本片只碰 `width == 0`）。
- **不是本片的事**：`writev` 的 iovec 数组仍由 IR 运行时/宿主在 guest 里走（它不在
  `WM_SYS_PTR` 里）；`getrandom(buf, 0)`、`readlink(path, buf, 0)` 这类同表行现在也走同一条
  零宽度规则，但宿主侧各自对 `len == 0` 的答案（`-EINVAL`/`-ERANGE`/0）不在本片范围。
- **AVX（VEX.L=1 / EVEX）仍是最大的语义墙**，与 §9f.10 相同；node 的下一道墙仍是
  "没有 `.symtab` 的模块没有函数边界"（§9f.18 末段）。

#### 补丁本身

`tools/x64lang/patches/d3-s6m-zero-length.patch`：在全新 `/tmp/v6k` 副本上
`patch -p1 -F0` 干净（**5 个文件**、11 个 hunk——`src/x64/wasm/lower.c6` 5、
`src/x64/wasm/module.c6` 2、`tests/run.sh` 2、`tests/fixtures/s6m_zlen.c` 1、
`tests/fixtures/s6m_ztrap.c` 1；+327/−18 行，全 `patching file`，无 reject、零 offset、零 fuzz），
`sh build.sh` 通过（c6c 自报 **24,308,172 B / 67,826 符号**，比第 38 片的 `24,306,616 B`
大 `+1,556 B`，全部是 `wl_emit_xlate` 的新语句与注释；磁盘上 `build/x64lang` 25,881,768 B /
sha256 `606851afe32c1e42a995a19c7e3b01a3a65461500d3c06d222d8ec1a4deaf249`），
`diff -r src tests` 与施工树完全相同。

### 9f.20 没有 `.symtab` 的模块用自己 unwind 索引里的 FDE 当函数边界（`d3-s6n-stripped-bounds`，S6n）

§9f.18 把 `MAX_INSNS` 那道墙推倒之后，闭包停在**另一个每函数上限**上，而它**不是常数问题**：

```text
x64lang: /tmp/ga_node/rootfs/usr/bin/node: node: synthesized seed sub_00000000105d0a20
  at 0x00000000005d0a20 in .text runs past its decode cap 0x00000000005d2a20 [66 0f ef c9 48 8d bd 00]
```

| 项 | 值 |
|---|---|
| 模块 | `node`（`55,702,976` B，stripped，无 `.symtab`） |
| `.text` | `28,004,352` B（`0x576000..0x202b000`） |
| `.dynsym` | `48,982` 行，其中 **`40,960`** 个是已定义 FUNC |
| 种子 | `sub_00000000105d0a20`（guest `0x105d0a20`），`st_value` **`0x5d0a20`** |
| 上方最近的 dynsym | `main` @ `0x5d6500`，差 **23,264 B** |
| 旧界 | `LF_SEED_CAP_BYTES` **8,192**（`0x5d0a20 + 0x2000`） |

那个地址**真的是一个函数入口**（`push %rbp` / `mov %rsp,%rbp` / `push %r15..rbx` / 栈探针
循环 / `sub $0x5c8,%rsp`，见 §9f.18 的字节）。**再抬一个数解决不了它**：两道 cap 存在的
理由是"别走进下一个函数或数据里"，而它们的替代品——"上方最近的符号"——在一个 stripped
模块里根本不存在。node 有 4 万个具名函数和 6.5 万个 FDE，绝大多数函数**一个符号都没有**。

#### 规则：模块自己断言的函数范围

ELF 里唯一由**编译器**写下、且说的正是"这一段 PC 是一个函数"的东西是 CFI 记录：每个函数
一条 FDE，而 `.eh_frame_hdr`（`PT_GNU_EH_FRAME`）是加载器自己用的排序索引。
`FDE pc_begin..pc_end` 断言的是"展开这段代码的栈帧从 `pc_begin` 开始、到 `pc_end` 结束"，
所以 `pc_end` 就是函数范围——它是模块**实际说出来的**东西，不是猜的，也不是一个更大的常数。

规则（**只对 `!has_symtab` 的模块**）：

```text
bound = min( 上方最近的 STT_FUNC,          /* 今天已有的 */
             覆盖种子的那条 FDE 的 pc_end,   /* 新：模块自己的断言 */
             它所在可执行 section 的 end )
```

命中断言时**两道 cap 不再参与**（cap 是安全阀，不是边界），剩下的只有解码数组容量
`lf_insn_cap`；而它现在也把该模块 unwind 索引里最大的 FDE 计入（同样只在 `!has_symtab`
且 ≤ `MAX_INSNS` 时），所以"模块说这个函数有 23,255 B"不会被一个 16 KiB 的地板截断——
`lf_insn_cap` 因此仍然是"从输入算出来的数"，不是常数。

node 的索引：**65,253** 条 FDE，覆盖 `.text` 的 **91.2%**，最大一条 **139,626 B**
（正好是那个 `_ZN2v88internal8compiler13CodeGenerator23AssembleArchInstructionE`），
种子那条是 `0x5d0a20..0x5d64f7` = **23,255 B**。

**它不会在函数内部造边界。** FDE 只用来**界住**一个已经是入口的种子；规则从不拿 FDE 的
start 去切函数，也不用 `endbr64`、对齐 `nop` 串、`int3` 填充这些**形状信号**——那些东西在
函数体内合法地出现（热/冷分块、间接跳转目标、对齐填充），拿它们当边界就是静默地把一个
函数劈成两半，产出**看起来成功、其实错**的提升。种子落在某条 FDE 内部
（`pc_begin < seed < pc_end`）时，界仍然是那条 FDE 的 `pc_end`，不会另开一个入口。

**没有断言时仍然按名字拒绝，并说出缺的是什么。** 尾注是这一片新增的：

```text
x64lang: …/noeh: noeh: synthesized seed sub_0000000000401000 at 0x0000000000401000 in .text
  runs past its decode cap 0x0000000000403000 [48 05 80 05 00 00 48 05]; the module asserts
  no extent for it: no .symtab row above it, no FDE covering it in its PT_GNU_EH_FRAME index,
  so 8192 bytes of LF_SEED_CAP_BYTES is the only bound
```

#### 实现：只读索引，不读 CFA 程序

- **`src/x64/elf.c6`**：`struct Unwind` 与 `parse_unwind`（`PT_GNU_EH_FRAME` → 头部四个
  字段 → 表首址 / 行宽 / 行数；行宽必须固定才可用，`uleb` 行宽整张表按"不可用"处理）、
  `unwind_extent`（二分一条行 + 解一条 FDE 的 `pc_begin`/`pc_range`）、
  `unwind_max_extent`（一次线性扫描，给 `lf_insn_cap` 用）。**不分配**：表在 `raw` 里
  就地读，一次查询 = 一次二分 + 一条 FDE；CIE 的 augmentation 串按字符顺序走
  （`L`/`P`/`R`/`S`），解出来的 FDE 编码按模块记一条。CFA 程序一个字节都不解——提升要的是
  边界，不是栈回溯。解析失败（版本、编码、行宽、CIE 截断、未知 augmentation 字符）一律
  **让索引不可用**而不是猜：调用方于是没有断言可用，并且**说出来**。
- **`src/x64/lift/discover.c6`**：`lf_unwind_end`（两道闸：只在 `!has_symtab` 问；只接受
  FDE 的 `pc_end`）、`lf_synth_bounds` 的界计算（断言命中时 `bound_what` 变成
  `"unwind bound"`、`insn_max` 变成 0——字节界已经是模块的断言，不需要第二条指令数界）、
  `lf_insn_cap` 的 FDE 折叠、`lf_zero_func_bound` 里的同一个界（零长度 dynsym 函数是同一
  条规则的另一半，只能让界**变小**，永远不会变大）。
- **`src/x64/lift/driver.c6`**：`lf_msg2[768]`——`err()` 存的是指针，而 `lf_msg` 已经被
  解码器那一行占用，所以"解码器那一行 + 缺什么的尾注"要拼进第二个缓冲。

#### 有 `.symtab` 的模块：一位不动，而且是**按构造**

规则的第一道闸就是 `!has_symtab`：unstripped 镜像走它原来的 sized-STT_FUNC 路径，新代码
一行都不执行。所以 §3 那些钉值不变的原因不是"碰巧没走到"，是"不可能走到"。

#### 实测：node 过了这道墙，露出的是另一类墙

```text
x64lang: …/node: unsupported two-byte opcode 0x0f 10 at 0x0000000011739712 in
  _ZN2v88internal17JSTemporalInstant5SinceEPNS0_7IsolateENS0_6HandleIS1_EENS4_INS0_6ObjectEEES7_
```

| 项 | 值 |
|---|---|
| 新墙 | `66 0f 10 8d 48 ff ff ff`（`movupd -0xb8(%rbp),%xmm1`） |
| 地址 | `st_value 0x1739712`，在 `_ZN2v88internal17JSTemporalInstant5SinceE…`（`st_value 0x1739470`、`st_size 1,051`）的第 674 字节 |
| 性质 | **解码器覆盖**，不是边界：`src/x64/decode/sse_forms.c6` 有一条测试明确把 `66 0f 10`（`movupd`）钉在子集之外 |
| 距离 | 失败地址从"种子的界"（`0x5d2a20`）移到 `.text` 里再往后 **18 MB** 的一条指令 |

所以 node 仍然到不了 `plan=`，但**这道墙与边界无关**，而且它是这一片之后才够得到的代码：
同一个 20 模块闭包、同一个 argv，之前 53.7 s 停在 `0x5d0a20` 的界上，现在跑 57 s 停在
`0x1739712`。`--survey` 停在同一处（`0f 10` 是硬解码错误，不是 `--lift-all` 可以跳过的
特性类），所以这一片之后 node 仍然报不出 `plan=`/`lift=`。

#### 夹具：证明"不切"与"拒绝"（`tests/run.sh` M2 L24）

一个 **119,783 B** 的函数（2 万条互不相同的 `addq $i, %rax`，是字节上限的 **14.6 倍**、
指令上限的 60 倍），体内带一个 `endbr64` 和一个 16 字节对齐填充串，`_start` 调它，guest
自己那条 `cmpq` 证明 2 万个加数一条没丢（exit 42）。三条断言把它和"更大的常数 / 形状信号"
分开：

- `plan=2 direct_functions=2`：如果规则在 `endbr64` 或对齐填充上切，函数数会变，或者和不再
  是 `200010000`（20,000×20,001/2）；
- 同一份源码用 `-Wl,-s -Wl,--no-eh-frame-hdr` 链（stripped，`.eh_frame` 还在、**索引没了**）
  **按名字拒绝**，报文里带种子、地址、算出来的界和缺的锚点；
- 报文里那个 cap 数字与夹具真实的 FDE 范围**互相夹住**（`119,783 > 8,192`），任一方向漂移
  就红；同一份源码的 unstripped 构建 `plan=2`，证明符号路径与 FDE 路径给出同一组函数。

#### 补丁本身

`tools/x64lang/patches/d3-s6n-stripped-bounds.patch`：在全新 `/tmp/v6l`（27..39 片）副本上
`patch -p1 -F0` 干净（**4 个文件**、14 个 hunk——`src/x64/elf.c6` 5、
`src/x64/lift/discover.c6` 7、`src/x64/lift/driver.c6` 1、`tests/run.sh` 1；+811 / −13 行，
全 `patching file`，无 reject、零 offset、零 fuzz），`sh build.sh` 通过（c6c 自报
**24,757,584 B / 67,972 符号**，磁盘上 `build/x64lang` 26,110,376 B / sha256
`1d4fb98e4a3d6813b906bfb8c0f59b16386ee8b2af2d5ac4850d934c8935e1d8`），`diff -r src` 与
`diff tests/run.sh` 与施工树完全相同，用它重出的三个钉值（静态 soft-mmu、真实对、uya-agent）
与施工树**逐字节相同**。

#### 钉值：一位不动（这就是本片的边界证据）

静态四组 `38,923,663` / `42,215,441`（`43f6c48a…`）/ `38,992,925` / `42,291,912` B、真实对
`33,377,179`（`74047c88…`）/ `33,377,167`（`ffd99df0…`）B 与 stdout 6 B / 2,031 B、
uya-agent `96,571,789` B / `e368c860…` 且 guest 打印 `uya-agent 1.1.0` 16 B、exit 0；
405/405（`mismatched 0`、`excluded 184`，工具重出的 `build/parity/guest.wasm` 仍是
`42,291,892` B）、docker `29/29`、guest `130 checks`；单元测试 9 个套件的计数一位不动
（decode 143、`wasm/module` 207、link 60、elf 22、lift 512、`wasm/blocks` 13、
`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23，全 0 失败）——本片**没有加任何 `test` 块**，
理由同 §9f.17/§9f.18：`lift` 的 512 槽注册表已经满了，`elf` 的 22 个也是钉值，所以提升侧
断言都在 M2 L24 里。

### 9f.21 trap reason 9 的文案补全（`d3-s6o-trap-reason-9`，S6o）

陷阱行的格式是 `x64lang: guest trap at 0x<16 位小写十六进制> reason N (<文字>)`，而 reason 6–9 的
文字在几处文案表里不齐：`js/errors.mjs` 的表只到 reason 5，`wasm/x64_runtime.c` 与
`src/x64/wasm/alu.c6`（`wa_trap_text`）的 `switch` 只到 case 8，`docs/semantics.md` 的 reason 表只到第 8 行。
本片只补**文案**，不改任何发射或语义：

| 文件 | 改动 |
|---|---|
| `js/errors.mjs` | 表里补 reason 6–9：`misaligned SSE memory operand` / `misaligned guest call stack` / `guest return address mismatch` / `host refused a service` |
| `wasm/x64_runtime.c` | 补 `case 9: return "host refused a service";` |
| `src/x64/wasm/alu.c6` | 补 `case 9: text = "host refused a service";`，并新增 `test "陷阱文本覆盖 reason 6 到 9"`（逐字节比对 reason 6–9 四行完整陷阱文本与长度） |
| `docs/semantics.md` | reason 表补第 9 行：主机拒绝了客户机无法绕过的服务（如 `rdtsc` 降成的 `clock_gettime(228)` 返回负 errno，见 §2.28），文字 `host refused a service`，退出码 132 |

#### 钉值：不变（只改文案表）

静态 busybox `--soft-mmu` `42,215,445` B / `113cb636…`、uya-agent `96,571,793` B / `7f6111d1…`
不动，原因是本片只动文案表（一个 `switch` 多一个 case、一张 JS 表、一行文档），不碰任何发射路径。
这是验收时的记录；本次落地**没有**重出这些产物（见下面「未做」）。

#### 补丁本身

`tools/x64lang/patches/d3-s6o-trap-reason-9.patch`：**4 个文件**、5 个 hunk——`docs/semantics.md` 1、
`js/errors.mjs` 1、`src/x64/wasm/alu.c6` 2、`wasm/x64_runtime.c` 1。落地时在 `/tmp/v6m` 的这 4 个基线文件
副本上 `patch -p1 --dry-run -F0` 与真实应用都是 exit 0（无 reject），应用后与施工树 `/tmp/v6o` 的对应 4 个文件
逐字节相同。这 4 个文件与 S6n 动的文件（`elf.c6`、`discover.c6`、`driver.c6`、`tests/run.sh`）互不相交，
所以本片追加在链末尾，与 S6n 的先后不构成文本依赖。

#### 未做

- **`_directDiagnostic` 尚未带 reason 文案**：直连路径的诊断输出仍不带这行文字，需要**另起一片补丁**。
- `tests/run.sh` 完整回归**没跑**。
- `build-wasm.sh` 完整链接**没跑**，所以上面的钉值是验收记录，不是本次落地重出的。

### 9f.22 fldcw/fldenv 强制控制字 bit 6（`d3-s6p-fpu-control-bit6`，S6p）

架构规定每次装载 x87 控制字时 bit 6 恒为 1：`fldcw 0x0000` 经 `fnstcw` 读回 `0x0040`，
`fldcw 0x003f` 读回 `0x007f`，`fldcw 0xffff` 读回 `0x1f7f`（保留位 7 与 13–15 读回 0）。IR 模型
（`x64.lower.x87` 的 `x87_fldcw`/`x87_fldenv`）与直连后端的 `fxrstor`（§9f.10）早就存
`(v & 0x1f3f) | 0x0040`；直连后端的 `fldcw`/`fldenv` 却只存 `v & 0x1f3f`，所以装入
`0x0000`/`0x003f`/`0xffff` 的程序读回 `0000`/`003f`/`1f3f`，硬件答 `0040`/`007f`/`1f7f`。这就是 §9f.10
记下并回退的那条既有偏差。本片是"明说要动这些字节"的那一片：它**改了发射路径**，钉值会动。

#### 改了什么

| 文件 | 改动 |
|---|---|
| `src/x64/wasm/lower.c6` | `WX87_FLDCW`、`WX87_FLDENV` 两处在 `AND 0x1f3f` 后各加一行 `OR 0x0040`；顶部注释改为"三条装载路径都存 `(v & 0x1f3f) \| 0x0040`"，不再写"`fldcw`/`fldenv` 留着不动" |
| `tests/fixtures/s6p_fpucw.c`（新增） | 差分夹具，原生 stdout 即 oracle。记录：`start`（`fninit` 读回 `037f`）、`fldcw` 7 个控制字、`fldenv` 4 个控制字（28 字节环境，cw@0）、`stenv`（`fldcw 0` 后 `fnstenv` 读环境里的 cw，存储路径不该变，必须仍是 `0040`）、`fstcw`（等待形式的读回） |
| `tests/run.sh` | 两处新增：`build_fixture s6p_fpucw.c s6p_fpucw`（接在 `s6m_ztrap` 之后），`d6_case s6p_fpucw "$FIXTURES/s6p_fpucw"`（接在 `x87fist` 之后） |

夹具构建参数：`gcc -nostdlib -static -no-pie -O1 -fcf-protection=none`。

#### 钉值：每个站点 +8 B（验收记录）

每个 `fldcw`/`fldenv` 站点多发 8 B（增量 = 站点数 × 8 B）；stdout 一位不动（6 B / 2,031 B），uya-agent 的 guest 输出 `uya-agent 1.1.0` 16 B、exit 0 与修复前逐字节相同。

| 项 | old（S6m） | new（S6p） | 增量 | 站点数 |
|---|---|---|---|---|
| 静态 busybox `--soft-mmu` | `42,215,445` / `113cb636…` | **`42,215,477`** / `acb83c5575f62a0d55b1da8e590862a470a6c3cfa10ae64167374f51f059b11d` | +32 | 4 |
| 静态 `--lift-all --soft-mmu` | `42,291,916` / `026b7f24…` | **`42,291,948`** / `ad764d3900762c81bdc26d812e493d7bf7b3d761c271c2a5ef06f933b91d0634` | +32 | 4 |
| parity guest | `42,291,896` / `f81a8fd4…` | **`42,291,928`** / `8d6f55c3afe8353743e6a13e0dbc4430f76e637673ccf8a5560502ee4bfa13d1` | +32 | 4 |
| uya-agent（`--lift-all --argv uya-agent,--version`） | `96,571,793` / `7f6111d1…` | **`96,571,817`** / `673dd4cea7b15d398aa13e31a9a2c20065b75d2ac8b86bc45d4f4cc3351bfe40` | +24 | 3 |
| 真实对 `echo hello` | `33,377,183` / `4fda9771…` | **`33,377,447`** / `92add96a5d6bf678ec52bb52b61767159c3db000518a6b2f6028e50d3232d67e` | +264 | 33 |
| 真实对 `--list` | `33,377,171` / `03241f3a…` | **`33,377,435`** / `8f6a52c800585b40d1229122f505e04ba5be30ff7c9b25f070f03d7767e924e5` | +264 | 33 |
| goal-acceptance 的 lift（不带 `--argv`） | `33,377,180` | **`33,377,444`**（sha 未核对，不写） | +264 | 33 |

- 静态 busybox 的 `--stats` 行（读自 `/tmp/v6p/build/pins/bb_soft.err`）：`funcs=3921 blocks=75178 instructions=273379 … bytes=42215477 … unsupported_insns=0`，只有 `bytes=` 动。
- goal-acceptance 的 lift 命令不带 `--argv`，口径与"真实对"不同；同一条命令在 S6m 上是 `33,377,180`，也是 +264。
- 同一输入（`/tmp/bb_static`、同一个 uya-agent ELF）上，S6m 基线的静态 busybox 与 uya-agent 值用未修复的 v6m 重出核对过，与文档钉值逐字节相同。
- `web/x64-alpine/image/build-agent-image.mjs` 第 31 行注释里的 `96,571,793` 同步成 `96,571,817`（`~92 MiB` 不变）。
- 上面是**验收记录，不是本次落地重出的**：落地时只对 `/tmp/v6p` 里已有的产物按大小找到，用 `sha256sum` 核对了大小与前缀（goal-acceptance 那一条除外），没有重跑构建。

#### 补丁本身

`tools/x64lang/patches/d3-s6p-fpu-control-bit6.patch`（8,310 B，与 `/tmp/v6p` 原件 `cmp` 逐字节相同）：**3 个文件、6 个 hunk**——`src/x64/wasm/lower.c6` 3、`tests/fixtures/s6p_fpucw.c` 1、`tests/run.sh` 2；+137 / −11 行。基线是 `/tmp/v6m`（已含 S6m、S6n、S6o）。与链上其它片不重叠：S6m 在 `lower.c6` 的最后一个 hunk 在 1372 行附近，本片在 6694、9305 附近；S6n 在 `run.sh` 的 hunk 在 7782 行之后，本片在 535、5805 附近；S6o 不碰这三个文件，所以追加在链末尾。在 `/tmp/v6m` 的干净副本上 `patch -p1 --dry-run -F0` 与真实应用都是 rc=0，无 `.rej`/`.orig`。

#### 验证（施工侧实际跑过的）

- **夹具**：修复前（v6m）直连输出与原生不同；修复后 `d6_case s6p_fpucw` 的 direct 输出与原生逐字节一致（`diff_rc=0`），`stenv`/`fstcw` 两条没被连带改坏。证明 bit 6 修复本身的是这个夹具。
- **单测**（10 个模块全 0 failure）：`wasm/module` 207、`wasm/lower` 4、`wasm/blocks` 13、`wasm/encode` 4、`wasm/flags` 9、`wasm/alu` 23、`lift` 512、`link` 60、`decode` 143、`elf` 22。
- **405/405**：`X64LANG_BIN=build/x64lang node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`，exit 0。
- **第 4 道闸（x87 语料）**：direct 后端支持的 9 个值运算 0 失配（`f2xm1`/`fyl2x`/`fyl2xp1`/`fpatan` 200/200/276/200 行；`fsqrt`/`frndint`/`fscale`/`fprem`/`fprem1` 各 200 行）。
- **goal-acceptance**：5/5 PASS，exit 0（`echo hello` 6 B、`--list` 2,031 B、`sh -c 'echo hi'` 3 B 与 Docker 逐字节相同）。

#### 未做 / 如实说明

- 完整 `tests/run.sh` 回归**没跑**；`build-wasm.sh` 完整链接**没跑**。
- 第 4 道闸里 `fxtract`/`fdecstp`/`fincstp` 共 216 行被 direct 后端按既有子集限制拒绝，**未核对**（不是本片引入）。
- 第 4 道闸**证明不了 bit 6 修复本身**：只有 `frndint` 用了 `fldcw`，而且那个控制字本来就带 bit 6（`0x037f | rc<<10`）；它只说明修复没有破坏 x87 值运算。
- `df -h` 在 goal-acceptance 里原始字节行是 FAIL（67 B 对 6,023 B），由 §5.3.2 通道判 PASS；"修复前就有"是**推断**，没有拿 v6m 对照实测。
- sub-165 的测试修复补丁也会改 `tests/run.sh`，但 hunk 位置不同；落地顺序在本片之后另行处理。（已由第 44 片 `d3-s6q-test-assertions` 承接，见 §9f.23。）

### 9f.23 测试断言与夹具对齐到本链自己的发射（`d3-s6q-test-assertions`，S6q）

链上 S6a 把 `vmovd` 收进解码器之后，"第一个未认领的 VEX 指令"不再在函数起点，而是在 +4 的
`vpaddd` 上；S4a 把 `f2xm1` 做成可 lift 之后，`sseref` 夹具那条 `d9 f0` 不再触发错误路径；
D2 的 stats 行在 IR 后端那里也有一份，宽模式 `stats backend=` 会把两个后端都匹配上。链头的
`tests/run.sh` 与两个 fixture 还停在更早的期望上，于是**每次全量都会红 13 条与发射无关的腿**。
本片不改任何发射路径，只把测试侧对齐：它就是第 42/43 条末尾两次预告、又两次"另行处理"的那份
测试修复补丁（早期版本留在 `/tmp/v6m_tests_fix.patch`）。

#### 改了什么

| 文件 | 改动 |
|---|---|
| `tests/fixtures/addrfunc.c` | `ADDRFUNC_AVX` 的回调在两条 `vmovd` 之间补一条 `vpaddd`（`c5 f9 fe c0`）：`vmovd` 被认领、`vpaddd` 不认领，于是"第一个未认领指令"落在回调 **+4**，skip 报告与硬错误才有对象可指 |
| `tests/run.sh` | 四条 VEX 腿新增 `skip_avx_op_hex` / `aa_op_hex` / `ad_op_hex` / `fp_avx_op_hex`（函数地址 +4 或 +8），期望字节 `[c5 f9 6e c7]` → `[c5 f9 fe c0]` / `[c5 f9 fe c1]`；`addrfunc_avx_direct` 的硬错误文案换成带类名的长句 `unsupported opcode: VEX map 1 pp 1 opcode 0xfe is not a modelled form at 0x… [c5 f9] in addrfunc_cb`；D2 三条腿的 grep 从 `stats backend=` 收到 `stats backend=direct funcs=`；`sseref` 腿的注释随夹具改写成 `fptan`（`d9 f2`） |
| `tests/fixtures/sseref.c` | 错误路径的输入从 `f2xm1`（`d9 f0`，第 5 片之后已能 lift）换成 `fptan`（`d9 f2`，直连后端仍无 lowering 行） |
| `src/x64/lift/tests.c6` | 三条 IR 形状断言：`@x64_dispatch_fn` 的行读取换新助手 `lf_test_fn_row`（名字不是十进制数，`lf_test_row` 读不了）；old-switch 的 case 标签 `label %c` → `label %L`（裸 `%c` 会被搜索代码自己的 `label %cont` 命中）；`DT_INIT`/`DT_FINI` 的"调用两次"从**相邻文本**改成在 `x64_init_module`/`x64_fini_module` 体内各数一次——运行时每次 hook 调用前都要压返回地址并写 `%rip`，两条 call 从不相邻 |

#### 补丁本身

`tools/x64lang/patches/d3-s6q-test-assertions.patch`（13,103 B）：**4 个文件、18 个 hunk、
+94 / −31 行**（`tests.c6` 4、`run.sh` 12、`sseref.c` 1、`addrfunc.c` 1；行数账目
`tests.c6` +53、`run.sh` +7、`addrfunc.c` +3、`sseref.c` ±0）。**基线是链头**
（`51efc9f` + 前 43 片），不是裸 `main`：本次在 `/tmp/v_chain`（`51efc9f` 的全新副本按链序重放
43/43 全 rc=0，其中 9 片带 offset、合计 36 个 hunk 有偏移、fuzz 0、reject 0）上核对，这棵
链头的 `run.sh` 是 8,839 行、sha256 `58f7a0b03fe37d5e38ed6a8a27bfbed0d61d0326f9f7ae38bfd3443a372da0e1`，
与上一轮的链头副本 `/tmp/s6q_work/base_s6p` 逐字节相同；在本链头上 `patch -p1 --dry-run -F0` 与
真实应用都 **rc=0、18 个 hunk 零 offset 零 fuzz**，无 `.rej`/`.orig`，用"链头 vs 套好后"重出的
diff 与补丁 `cmp` **逐字节相同**（`73071f803297c939a8c211169393c64bb1c979b88b73ddacf6cb2b36d801aacd`）——
所以本片**不需要重导**。对照：同一份补丁贴到**裸 `main`**（不贴链）上，`run.sh` 的 12 个 hunk 里
11 个带 `-103` 行 offset（`main` 的 `run.sh` 6,637 行 / 317,491 B，链头 8,839 行 / 425,187 B），
且四条 VEX 腿会红——那是错误基线的账，不是本片的账。链头重放本身是可复现的：第二次重放
（`/tmp/v_chain_log`）与第一棵链头树 `diff -rq` 无差异。与 S6p 不相交：S6p 在 `run.sh` 的 hunk 在
532、5805 附近，本片在 214–5542，实测零 offset。`/tmp/v6m_tests_fix.patch`（9,242 B、3 文件
14 hunk、无 `tests.c6` 部分）是本片的早期版本，内容被本片完全覆盖，**不可先后套用**。

#### 验证（本次实测，链头与链头+本片两棵树并行全量，各自 `LOCK`）

| `tests/run.sh` | 链头（无本片） | 链头 + 本片 |
|---|---|---|
| 汇总 | `1157 ok, 1 skip`、22 条 `FAIL`、exit 1 | **`1170 ok, 1 skip`**、9 条 `FAIL`、exit 1 |
| 转绿 | — | 正好 **13 条**：`ifunc_skip` 的 skip 报告 1、`addrfunc_avx` 3、`addrfunc_avx_direct` 1、`funcptr` 1、D2 bucket 3、`sseref` 4 |
| `c6` 单测 | `1465 test(s) across 15 modules, 0 failure(s)` | 同左 |

- 每轮 real `5m13s`；期间另有 `c6c` 的 `c99-suite.sh -j 44` 在同机跑，唯一影响是日志里冷启动
  ms 一行的读数漂移，`ok`/`FAIL` 条数与结论不受影响。
- 单独跑 `node tests/budget.mjs` 两棵树都 exit 1，唯一 `FAIL` 同为
  `hello.wasm 8193 bytes > budget 8192 bytes`；`run.sh` 剩下的 9 条 `FAIL` 逐条同名，全是这一条
  带出的 `m3 budget` / `L29` / `L30` / `x64lang M4`。

#### 记账：`hello.wasm 8,193 B > budget 8,192 B` 是**基线既有项**，本片不修

- 预算断言 `tests/budget.mjs:22` 的 `['hello.wasm', 8 * 1024]` 在 `main`、链头、链头+本片三棵
  树里逐字节相同，本片没碰它。
- 同一条 `FAIL` 在三份全量日志里都有：上一轮 `/tmp/s6q_work/full_old.log:1406`、本次套片后的
  `full_new.log:1407`、套片前的 `full_chainbase.log:1414`。
- 实测两棵树的 `build/hello.wasm` 都是 `8,193` B 且 sha256 同为
  `1052e7c0503f29f8bd6a27b33fc61799adf4a4374aedf0e1c0993a7e9a2cfe78`——本片只动测试与 fixture，
  **对提升产物零影响**（两棵树 `build/` 下 206 个 `*.wasm` 逐个 sha 相同、diff 0），预算红线片前
  片后一致；要修它是另一片的事，不在本片口径里。
- 但**主机二进制的账要记清楚**：`src/x64/lift.c6:1045` 用 `#include "lift/tests.c6"` 把本片改的
  那个文件文本内联进 `build/x64lang`，所以 `build/x64lang` 从 `26,179,664` B 变到
  **`26,182,672` B（+3,008）**；两棵树各自重跑 `build.sh` 的 sha 可复现（`6be2351f…` 对
  `f5d07823…`）。"提升产物"那张钉值表因此一位不动，而任何钉住 `build/x64lang` 自身 sha 的地方
  要按这 +3,008 B 记账。
- `full_old.log` 的成色顺带更正：它就是**套了断言修复之后的链头**日志（`1170 ok` / 9 `FAIL`，
  与本次套片后的 `full_new.log` 除路径、PID 与计时行逐行同构），**不是**"未套片"的对照；未套片
  的对照是本次的 `full_chainbase.log`（`1157 ok` / 22 `FAIL`）。

#### 未做 / 如实说明

- 四道硬闸本次只跑了第 3 道（单测，两棵树各 15 个套件）与 `tests/run.sh` 全量；静态产物、
  405 applet、x87 语料三道没跑——本片不碰发射路径，提升产物的钉值不需要重出（`build/x64lang`
  自身 +3,008 B 这一笔见上）。
- `tests/run.sh` 的 `1 skip` 是宿主工具链缺件的既有跳腿（与本片无关，两棵树相同）。

## 10. D5 step 0 实测（`tools/x64lang/patches/d5-s0-data-carve.patch`，基线 `51efc9f` + S1 + S2 + S3 + S4 + S4a）

编号照 §2.2 的优化清单：本节就是那份清单的**第 0 项**——"data 段不重发 `.text`"。
（§11 留给 S5，本节先落 D5 的第一笔。）以下全部是对 `51efc9f` 干净副本按 S1 → S2 → S3 →
S4 依次 `patch -p1` 之后接本补丁（第五张）、`sh build.sh` 通过之后的实测。S4 只动
`lower.c6` 的 xadd，与本节的两个文件不重叠；带不带 S4，本节重出的静态 busybox 产物
sha 完全相同，所以下表两种基线都成立。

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

`--stats` 里每模块留一张逐字节 bitmap（覆盖 `[base, base + image_size)`，静态 busybox 是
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
| **gz** | **3,504,901** | **2,953,936** | **−550,965（−15.7%）**（同一份字节在本机 Node zlib 1.3.1 上读 **2,966,888**，见下） |
| B/指令 | 157.44 | 154.37 | −3.07 |
| gz/指令 | 12.82 | 10.81 | −2.01 |
| data 段自身 gz | 713,647 | 162,951 | −550,696 |

gz 一列的 2,953,936 是最初测这个补丁那台机器的读数；**产物 sha 是唯一门禁**，同一份
`fb2f5fa3…` 字节在本机（Node v24.13.1 / zlib 1.3.1）上读 **2,966,888**（改前同一命令
读 3,504,901 不变），差 12,952 B（0.4%）纯属 zlib 实现差异。`docs/x64lang-lifter-memory.md`
§8 ④ 记录了同一现象。

对账（新的 `--stats` 行，`data_bytes= dropped_code_bytes= data_segments=`）：

- `dropped_code_bytes=840248`、`data_bytes=294227`，两者和 **1,134,475** = 上表四个
  `PT_LOAD` 的 `filesz` 之和，一个字节不差。
- `840,248 / 897,296`（`.text`）= **93.64%**；按第 1 段（897,342 B）算同样是 93.64%
  （raw 收益 0.80 MB，也是 §2.2 预估 0.48 MB 的 1.7 倍）。
- 第 1 段里留下的 `897,342 − 840,248 = 57,094 B` 是不可达解码尾巴 + 对齐填充 + 被吸收的
  短洞；非可执行三段 `616 + 235,112 + 1,405 = 237,133 B` 全留，合计 294,227 B
  （`237,133 + 57,094`，与 `data_bytes` 对上）。
- `data_segments=264`：段头约 10 B/段，264 段即约 2.6 KB 固定开销，已含在 −838,339 里。
- 1:1 形状同样受益：`39,748,413 → 38,910,334 B`（−838,079），同一批计数器
  （`dropped=840,248`）——说明 carve 与地址翻译形态无关。

gz 结论（§10.5 的诚实判断）：被丢掉的 840,248 B 是 x86 指令字节，不是零填充（data 段里零
只占 11.4%），按 65.6% 的比率压出 550,965 B（0.525 MB）的 gz 收益，**比 §2.2 预估的
−0.4 MB 还多 0.125 MB**。

### 10.4 验收

| 验收 | 命令 / 事实 |
|---|---|
| ① 体积五联表 | 上表：raw 43,040,452 → 42,202,113、code 不变、data 1,135,242 → 296,903、gz 3,504,901 → 2,953,936、elem 不变；新产物 sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`（旧产物 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`，重合说明基线可复现）；`dropped_code_bytes=840248` 对 `.text` 897,296 B。**S5f 之后**（`wl_push` 修复，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.9）整条链跑同一条命令读 `7a6530ed…`，大小与 `--stats`/`--list` 都不变——本行是 d5-s0 落地当时的登记值；**S5g 之后**读 **42,203,967 B / `45e9b643…`**（cmovcc 写宽度，`docs/x64lang-s5-tcb-argv-plan.md` §6.1.10） |
| ② 全 applet 逐字节（**门禁**） | `node tools/parity/all-applets.mjs --backend direct --guest … --jobs 8`：`applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`，66.3 s。语料用的是 `busybox:1.36.1-uclibc` 的 busybox，两侧都用本轮 x64lang 重出：**改后 guest 42,278,569 B / `4869aaa1…`，改前（S3 树）guest 43,118,115 B / `0bd2763a…`——后者与上一轮 405/405 的 stamp 逐字节相同**，所以这次对比的确实是"同一个程序的改前 vs 改后"，不是陈旧产物。全栈（S1..S4 + d5-s0）又复跑一次：`405/405`、65.3 s、`excluded 184`，guest 由带 S4 的编译器重出（42,278,564 B），与不带 S4 那次 **code 段逐字节相同**（41,970,858 B），只差 data 段 5 B（firmware/argv 侧的重生成，与本补丁的两个文件无关），所以 S4 对本项零影响 |
| ③ 无补丁依赖的 spot check | `--list`：旧产物 404 行 vs 新产物 404 行 `diff` 空，两者又与 native alpine busybox 的 `--list`（404 行）逐字节相同。`df -h`：两个 guest 走 harness 自己的 `--wasm-case` 通道，stdout 均 67 B（`Filesystem … Mounted on` 一行），`cmp` 相同、exit 0 |
| ④ D2 子集 + S3 fixture | `bash out/d2-subset.sh /tmp/d5s0/build/x64lang` → **32 ok / PASS**（IR 参考腿需要 clang，所以这条在带 `clang` 的 PATH 下跑）。S3 fixture `fixmain --lib libdso.so --soft-mmu` → `modules=2 relocs=3 copies=0 plts=1`、6,577 B（S3 记录是 6,655 B；data 段 2,829 → 2,751 B：70 B 代码不再重发，段头/切段把差额补回来一部分）、宿主 exit 7、stdout `42\n`；全栈（带 S4）复跑 D2 同样 **32 ok / PASS**，S3 fixture 产物 sha 与不带 S4 时逐字节相同（`1a8860b2…`） |
| ⑤ 补丁本身 | 全新 `51efc9f` 副本依次 `patch -p1` S1/S2/S3/S4/d5-s0 干净（本补丁 2 文件、+260/−10 行），`diff -r src` 与施工树完全相同（只多 S4 的 `lower.c6`），`sh build.sh` 通过（21,957,877 B / 63,638 符号），用它重出静态 busybox 产物 sha 与"不带 S4 的施工树"逐字节相同：`fb2f5fa3…`、42,202,113 B、同一批计数器 |
| 单元测试 | `c6c -I src -test`：`wasm/module` 186、`wasm/blocks` 13、`wasm/lower` 4、`wasm/encode` 4，全部 0 failure（与 S3/S4 的计数相同） |
| `--stats` 新行 | `x64lang: stats data_bytes=294227 dropped_code_bytes=840248 data_segments=264`，单独一行：上面那条 `backend=direct …` 是冻结契约（`tests/run.sh:5209` 的 `d2_stats_re` 锚了 `$`），没有增删字段 |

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
