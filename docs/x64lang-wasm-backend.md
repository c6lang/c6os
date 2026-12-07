# x64lang 原生 wasm 后端（direct backend）

## 状态（2026-12-07 实测，lifter `main` `51efc9f`）

**已落地，并且是默认后端**——但只到「单模块自包含」这一步；本文 §架构 里的
hybrid 兜底与跨模块共享表**都还没有**：

| 事实 | 证据 |
|---|---|
| 源码在 lifter 仓 `src/x64/wasm/{encode,lower,alu,blocks,flags,module}.c6`，**纯 c6**，全程不经 LLVM IR / `opt` / `clang` / `wasm-ld` / `wasm-opt` | `x64lang <exe> -o out.wasm` 直接产 wasm32；`--backend=ir` 才是旧的 IR+clang 路径；`X64LANG_BACKEND=<ir\|direct>` 选默认 |
| 默认值 = `direct`（不是本文件历史上的「默认 ir」） | `src/main.c6` 的 `Cli.backend` 缺省 `BACKEND_DIRECT`，`--help` 同样以 direct 为默认 |
| **只能单模块**：`--module`、`--rtld`、`--table-base`、`--program-module`、`--cache-dir` 被按名拒绝；`--lib`/`--lib-path` 自 S1 起被接受但不发射 | `src/main.c6::run_direct()`：`--module/--rtld/--table-base` 仍是 `"--module/--rtld/--table-base describe IR loader metadata (D3)"`、`--program-module` 仍是 `"--program-module is an IR-path link mode; the direct backend emits a self-contained module"`；`--lib`/`--lib-path` 现在只走到 `x64lang: stats backend=direct modules=<n> relocs=<n>` 然后 `x64lang: d3: multi-module emission not implemented (needs the guest-addr resolver)`（`tools/x64lang/patches/d3-s1-libs.patch`，对 pristine `51efc9f` 可应用） |
| 表外指令是**硬错误**，没有静默回退 | 打印 `0x… [ bytes ] mnemonic`、退出码 1，且不写半成品（模块只在完成后 rename 到位）；`--survey` 用实测覆盖率回答「能编多少」 |

因此 §架构 里「未覆盖部分用一条 `call $slow` 兜底」「跨模块走共享 imported
table」属于 **D3（program model）**，尚未实现。当前直出只覆盖**单模块静态程序**
（例如静态 busybox）；动态 DSO 程序（alpine:3.22 镜像自带的 `/bin/busybox` +
`libc.musl-x86_64.so.1`）仍必须走 IR 链（`--backend=ir` +
`tools/x64lang/build-guest-fast.sh`），直到 D3 落地。

c6os 侧现状同样是 IR 链：`tools/x64lang/build-guest-fast.sh`（IR →
`opt`/`llvm-split` → `clang --target=wasm32` → `wasm-ld` → `wasm-opt`）、
`tools/x64-docker-guest.mjs` 的 x64lang 参数，以及 `docs/PROVENANCE.md` 记录的
shipped guest（11,346,777 B、`e2edd99d…`）都是 IR 产物。切到直出需要 D3，或先做
一次显式的「单模块静态 guest」切换并同步 PROVENANCE。

## 目标

给 x64lang 增加一个**原生 wasm 后端**：从 x86-64 直接发射 wasm32 字节码，
不再经过「x86-64 → LLVM IR → clang -Oz → wasm」这条链。产物必须满足与现
有 IR 链**相同的 guest ABI**（同样的导入/导出/内存布局/软 MMU 语义），因而
现有 host、adapter、firmware、动态模块机制全部照用。

动机（实测，钉在 `run-Et7xxG/guest.wasm`，43,130,864 B，code 41,154,772 B）：

- 当前 IR 链：318,738 条 x86 指令 → 129 B wasm/指令，其中地址机制（const
  36.5% + locals 24.1% + arith 11.3% + control 9.4% + global 7.4% + cmp 1.7%
  ≈ 66%，约 27 MB）主要是被内联到每个访存点的软 MMU 翻译；`%st` 寄存器流量
  只占 ≤8%（mem2reg 已经做过），lazy flags 只值 0.2%。
- 直出原型（`/tmp/directwasm/emit.mjs`，WAT + binaryen 136）：覆盖 busybox
  87.6% 的指令，投影 code 4.6–6.2 MB（中位 5.2 MB）、镜像 6.5–8.1 MB（中位
  7.1 MB，约 6x 小），9.4–20.2 B/指令；未覆盖部分用一条 `call $slow` 兜底。
- 中间一步（把软 MMU 走 outline 成 `noinline`）在现有 IR 链里就能拿到 4x，
  与直出后端不冲突，两者可以同时做。

## 内存（2026-12-07 实测）

直出静态 busybox（`--soft-mmu`，43,040,452 B；宿主 `tests/direct_host.mjs` 跑完
`busybox --list`，404 行）。窗口表由模块自己导出（`__w_win_table`），逐行读出来是：

| 行 | guest 基址 | 大小 | 说明 |
|---|---|---|---|
| image | `0x400000` | 1.12 MiB | 镜像窗口，装 ELF 本体 |
| brk | `0x4000000` | 4.00 MiB | 堆窗口 |
| ram | `0x6000000` | 0.06 MiB | |
| ram | `0x20000000` | 1.00 MiB | |
| mmap | `0x80000000` | 16.00 MiB | mmap 竞技场，**固定预留** |
| ram | `0x7fffff010000` | 8.00 MiB | guest 栈，**固定预留** |
| **合计** | | **30.25 MiB = 484 页** | 无 `max`，可按需 `memory.grow` |

- 跑完一次 `--list` 内存**增长 0 页**（30.25 MiB 保持）——启动即到顶，之后不动。
- **93% 是固定预留**：16 MiB mmap + 8 MiB 栈 + 4 MiB 堆 = 28 MiB，guest 镜像本身
  只占 1.12 MiB。要压内存应该让这三块**按需增长**（min 取小、首次触达再
  `memory.grow`），而不是去改代码生成——这与 D5 的体积目标是两条独立的线。
- IR 侧 shipped guest（`busybox-sh-uya.wasm`，11,346,777 B）声明初始内存 298 页 =
  **18.63 MiB**；它的窗口由 `x64_mmu_window_*` 在运行期管理。
- 宿主进程峰值 RSS（含模块字节与 V8 编译，不等于 guest 内存）：直出单跑 `--list`
  **144.6 MiB**；`/full/` 页 10 次独立启动的 applet 验收 **298.9 MiB**。

### x64lang 自身的内存（2026-12-07 实测，S1+S2+S3 构建）

测法：`/tmp/peak.sh` 每 2 ms 采一次 `/proc/<pid>/status` 的 `VmHWM`（环境里没有
`/usr/bin/time`；`getrusage(RUSAGE_CHILDREN)` 会被 fork 前拷贝父进程页表污染，
不可用）。采样器先用一次已知的 200 MiB 分配验证过（读到 244.6 MiB 含 Node 基线）。

| 场景 | 指令数 | 输出 | 峰值 VmHWM |
|---|---|---|---|
| 静态 busybox 全量发射（`--soft-mmu -o`） | 273,986 | 43,040,452 B | **648.9 MiB** |
| 静态 busybox `--survey` | 273,986 | — | 544.0 MiB |
| 镜像动态对 `--survey`（2 模块） | 79,822 | — | 165.7 MiB |
| 早退（参数/布局错误） | — | — | 12.8 MiB |
| `--version` | — | — | 1.6 MiB |

- **内存随指令数线性增长，约 2.0–2.1 KiB/指令**（两个场景算出来一致：
  544.0/273,986 = 2.08 KiB，165.7/79,822 = 2.12 KiB）——说明每条指令的中间表示
  （Plan/block/insn 记录、字符串与多态节点）才是杠杆，不是输出缓冲。
- 输出只占 41 MiB，峰值 649 MiB ≈ 输出的 15 倍；要降的话先看 per-insn 记录，
  再看发射时的模块缓冲（它是先全量建好再写盘的）。
- 6 GiB 的 `MemoryMax` 守卫相当宽松：最重的一次 649 MiB，`MemoryHigh=4G` 从未触达。

## 架构

```
           ┌────────────── src/x64/wasm/encode.c6   字节码发射器（LEB128、
           │               section、type/func/code/data/elem/import/export）
 x86-64 ──┤
           ├────────────── src/x64/wasm/lower.c6    x64 → wasm 降级（GPR/标志/
           │               访存/分支/调用），复用 decode + lift 的块划分
           │
           └────────────── src/x64/wasm/module.c6   函数/模块组装：locals 分配、
                           分派器、elem 表、热函数直出 / 冷函数回退表
```

- **编码器**：纯 c6，不依赖 clang/binaryen/wabt。API 以「函数体 builder」为
  单位：`w_begin_body` / `w_local_get` / `w_i32_const` / `w_if` / `w_br_table`
  / `w_end` …，最终 `w_finish_module` 产出 `u8[]`。所有长度写两遍或回填
  （先留 5 字节 LEB，再截断）。
- **降级**：x86 的 16 个 GPR、RIP、RFLAGS 映射成 wasm locals（不落内存），
  guest 栈仍在 guest 内存里；flags 用 lazy 方案（记录最后一次写 flags 的操作，
  `jcc`/`setcc`/`adc`/`sbb` 时才物化）；访存走与 IR 链一致的软 MMU 语义
  （窗口表 + 越界 trap），窗口命中时退化成裸 `i64.load/store`。
- **控制流**：每个 x86 函数一个 wasm 函数；块内直落，条件跳转 `br_if`，
  间接跳转/switch 走 `br_table` + 边界 trap（对应现有 reason 4）。跨函数调用
  在同模块内用 `call`，跨模块（动态 DSO）走共享 imported table + 运行时的
  addr→slot 映射（已落地的 module/rtld 基础设施）。
- **兜底（hybrid）**：不在 v1 子集里的指令或函数，整函数交给现有 IR 链编成
  一个 wasm 模块，经共享 table 调用；直出模块里对它的调用是一条 `call_indirect`。
  这样覆盖率不必等子集补齐，第一版就能跑真程序，且直出/回退比例可度量。

## 子集 v1（按 busybox 频次排序）

整数 ALU（add/sub/adc/sbb/and/or/xor/neg/not/inc/dec/cmp/test）、mov/movzx/
movsx、lea、移位/循环移位（含 imm 与 cl 形式）、imul（单/双/三操作数）、
mul/div/idiv、push/pop（guest 栈）、jcc/jmp/call/ret、setcc/cmov、cdqe/cqo、
nop/endbr64、syscall、rdtsc 级别的无害指令。

明确不在 v1：x87/SSE 浮点、字符串指令、复杂 SIMD、signal 返回、TLS 的
general-dynamic（这些整函数回退 IR）。

## 里程碑

| 里程碑 | 内容 | 验收 | 状态（2026-12-07） |
|---|---|---|---|
| D1 | 编码器 + 垂直切片：hello fixture 直出可运行 wasm | `WebAssembly.validate` 通过；与 IR 链同样 stdout/exit code；`tests/insns.sh` 不受影响 | 已落地 |
| D2 | m2 fixtures（hello/sumloop/args/aluops）直出，与 IR 链逐字节输出一致 | `tests/run.sh` 里新增的直出对照用例全绿 | 已落地 |
| D3 | 覆盖度量 + 回退：busybox 每函数分类，直出/回退比例与体积/速度报告 | 真 guest 能跑 `busybox echo hello`（或明确列出回退函数清单） | **未做**：`run_direct()` 拒绝 `--lib/--module/--rtld`，也没有 hybrid 回退；只剩 `--survey` 的覆盖率度量 |
| D4 | 驱动集成：`--backend=ir\|direct\|hybrid`（默认 ir，行为不变），stats 行 `backend=` | 默认产物 hash 不变；直出用例进 `tests/run.sh` | 已落地但**默认反了**：缺省是 `direct`，`--backend=ir` 是显式逃生门，`hybrid` 不存在；`--stats` 有 `backend=direct/direct_functions=/direct_insns=/unsupported_insns=` |
| D5 | 速度/体积收尾：outline 软 MMU、窗口免翻译、`-Oz` 级常量折叠 | 镜像 ≤ 12 MB（D5 目标）与 guest 基准对照 | **未做，且差距是实测的**：静态 busybox 直出 43,040,503 B / 157.4 B per instruction（gzip 3,508,346 B），对 shipped IR 11,346,777 B / 41.5 B per instruction（gzip 1,831,681 B）——直出是 IR 的 3.8×，离本文件的 9.4–20.2 B/指令投影还差 8–16×；`wasm-opt -Oz`（binaryen 120）目前直接 `error validating input — all used types should be allowed`（function 3918），所以连"补一刀"的前置条件都还不满足。逐项拆解见 `docs/x64lang-direct-d3-plan.md` §2.1 |

## 风险与约束

- wasm 是结构化控制流：x86 的任意跳转必须先划块；块划分复用 lift 已有的
  leader 集合，新增「直出边界」分析。
- 栈帧/red zone/信号栈：v1 只支持不依赖信号的函数，其余回退。
- trap 语义必须与 IR 链一致（同一个错误串、同一个 reason 编号），否则 host
  侧的 reason 4 处理与测试会分叉。
- 不允许出现「静默跳过」：任何未降级的指令都必须是显式回退或显式 trap。
  （实测：当前实现选的是「显式硬错误 + 退出 1」，比静默跳过更严格，但也意味着
  表外指令**没有**回退路径。）
- 依赖：动态模块/共享表/rtld 已在 x64lang `6b816fc` 落地（**IR 链**）；直出模块要
  复用同一套导入导出约定（`env.__indirect_function_table`、同一 memory 尺寸）才行。
  今天 `run_direct()` 直接拒绝这些 IR 装载器选项——这是 D3 的入口条件，不是配置项。

### CI 门禁

两份实测工具已进必跑清单（`tools/ci/run-node-suites.mjs`，与 `wasm-size-report`、
`x87-golden` 同一张表，`make check-node-suites` 与 `.github/workflows/tests.yml` 同源）：

| 套件 id | 契约（漂了就红） |
|---|---|
| `x87-group-audit` | 从**已提交的** `web/x64-alpine/image/image.bin` 按 manifest 偏移取出镜像自带的 musl libc（不下载，sha256 钉死）：必须仍是 **24 站点 / 17 body / 9 个助记符出现 / 同样 7 个从不出现 / `exact_sites=11`、`transcendental_sites=13`**，逐助记符与逐 body 计数一致；`--verify` 13 条自检全过，`--json` 与 `--md` 两次运行逐字节相同，套件自己按节头重扫仍得 **84 个 `d9 f0..ff` 字节对（24 个指令起点、60 个字节落在指令内部、0 个数据）**。 |
| `direct-coverage-inventory` | 在自造语料（3 个 ELF / 2 个唯一 / 1 个别名 / 1 次 survey）上钉住 `refused=18`（`x87` 13 + `xadd` 5，无未分类）、语料口径行、按字节回查得到的 ELF 自身 vaddr、`--replay` 两次 JSON+MD 逐字节相同、录制缺失即 survey 报错（不是 0 条拒绝）、非 ELF 的 `--libs` 按名拒绝（退出 2）。 |

两者都自带离线模式（`x87-group-audit --listing`、`direct-coverage-inventory --replay`），
**不需要 lifter 构建、不需要 wasm 工具链、无网络、无 docker**；libc 腿只在宿主有
`objdump` 时跑，缺 binutils 时打印 SKIP，不拿自造 fixture 冒充实测。
