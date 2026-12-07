# 缺口登记表：直到 405/405 applet 与原生逐字节一致

> 2026-12-07 校：实测依据是 `docs/parity.md` §9.2（`--backend direct --jobs 8`，
> 405 applet 语料 `byte-identical 405, mismatched 0`）。A1–A6、B7 据此改为
> `closed`；A8 与 B1–B6 仍 `open`。

目标：`busybox:1.36.1-uclibc` 的 **所有 405 个 applet**，同一 argv/env/stdin
在原生 x86-64 与 wasm 后端编出的 guest 中运行，stdout/stderr/退出码逐字节相同。
任何一处不一致都是缺口，必须登记、最小复现、修复、回归。

本文件是缺口清单：发现缺口先在这里加一行，再改代码；修完把状态改为
`closed (证据)`，不许「差不多就行」。405 applet 语料的实测数字以
`docs/parity.md` 为准（当前是 §9.2：`--backend direct` 405/405 逐字节一致）。

## A. 指令级缺口（direct 后端覆盖）

来源：`x64lang --backend=direct` 的编码覆盖表与 `unsupported_insns` 统计。
每项验收 = 解码+lowering+编码单测、原生 vs 直出 wasm 的差分 fixture、
`--compare`（direct vs IR）逐字节一致。

| # | 缺口 | 影响 | 状态 |
|---|---|---|---|
| A1 | shifts/rotates（`shl/shr/sar/rol/ror/rcl/rcr`，含 `cl` 变体与 flags） | 几乎所有真实程序 | **closed** — `docs/parity.md` §9.2：`--backend direct` 下 405 applet 语料 `byte-identical 405, mismatched 0`。它曾是 busybox 直出 lift 的第一个报错：`0x40105f [48 c1 ee 3f] shr` |
| A2 | `mul`/`imul`/`div`/`idiv` 的 helper 形态（64-bit、单操作数、flags 副作用） | busybox 算术、`expr`/`awk` | **closed** — 同上；此前 direct 基线里 22 条 `guest trap … reason 2`（`0x4035c2` 除法错误）在这轮里全部转绿（`docs/parity.md` §9） |
| A3 | `adc`/`sbb`/`pushf`/`popf`（进位链与 flags 往返） | 大数运算、`printf`/`awk` | **closed** — 同上（`mismatched 0`） |
| A4 | `xchg`、`cmpxchg`、`bt/bts/btr/btc`、`xadd` | busybox 原子/位操作 | **closed** — 同上（`mismatched 0`） |
| A5 | SSE 族（packed FP、`movups/movaps`、`cvt*`、`cmpps`、shuffle、`pxor` 等） | busybox 的 `printf` 浮点、`sort`、`awk` | **closed** — 同上（`mismatched 0`） |
| A6 | 字符串指令（`movs/stos/lods/scas/cmps`，`rep` 前缀） | `memcpy`/`strlen`/`cat`/`grep` | **closed** — 同上（`mismatched 0`） |
| A7 | 间接调用目标发现（`call *reg`/`call *mem`、跳转表） | 函数指针、`qsort`、`awk` | closed (x64lang d66bd46：绝对跳转表/立即数函数指针已 seed，fnpsave/jtabs 差分过) |
| A8 | `--program-module` 与 direct 的组合（入口/ argv/表布局） | 默认后端切换 | open（program-module 合并后验证） |
| A9 | ~~auto 覆盖扫描~~ → 已改为「默认 direct、未覆盖即报错」（x64lang 42475ad） | 默认后端 | closed |
| A11 | usage/help 文本路径（`bb_show_usage()`）在栈行基址以下 8 B 取值（`bad guest address 0x7fffff00fff8 width 0x8`） | 405 applet 语料 direct 基线里 **303/378** 条失败都是它 | **closed — 不是当前 x64lang 的缺口，是产物陈旧**：这 303 条全部来自 `build/parity/guest.wasm`（gitignore 的构建产物）被**早于 x64lang `54747b8`**（guest 间接跳转经 funcref 表分发）的版本 lift 过；同一个 ELF、同一个 `--argv`、同一个 adapter 重新 lift 后 303 条全部消失，语料 27 → 366 逐字节一致（`docs/parity.md` §9.1）。产物现在带 provenance stamp，`all-applets.mjs` 跑之前跟当前 x64lang 比对并自动重建（`--no-build` 则报错打印命令） |
| A10 | `xgetbv`（`0f 01 d0`）未进 direct 覆盖表 | 静态 glibc 的 IFUNC resolver 在 `main` 之前就执行它 | **closed (x64lang `500e4bc`)**：direct 已建模 `xgetbv`（`XCR0 = 0x3`，`ECX != 0` 报 reason 5，x64lang `docs/semantics.md` §2.10）；实测 x64lang `tests/fixtures/xgetbv.c` 经 `tools/x64lang-parity.mjs run --backend=direct` 逐字节 PASS（2026-12-07）。静态 glibc 的 fixture 在 direct 下**仍然构建失败**，但原因已不是它：block model 报 `jump target is neither a block of this function nor a lifted function`（`--survey`：`refused=99`，以 alu fixture 为例 plan 818 个函数，首条拒绝 `incssp` `f3 48 0f ae ea`）。那 8 条仍在 `tools/parity/corpus.json` 里声明 `backends: ["ir"]`，理由已换成这条当前阻塞（`docs/parity.md` §11.1） |

## B. 语义/运行时缺口（IR 路径同样存在）

| # | 缺口 | 现象 | 状态 |
|---|---|---|---|
| B1 | guest x87 剩余形态：`fistp/fild m64int`、`fld %st(0)`、`fadd m32`、`de` `fsubr/fdivr` | busybox 浮点格式化、`awk` | open（sub-39 补丁带剩余项） |
| B2 | 软 MMU（**仅 IR 路径**）：`x64_mmu_bootstrap()` 非零 → trap 0x0/reason 3；窗口几何与 `lift/addr.c6` 不一致（21 个 `tests/mmu_sw.sh` 失败）。direct 后端不走这条运行时，它把窗口表写进产物（D5 已关闭） | 大内存程序、`sort`/`tar` | open |
| B3 | adapter 不给已装载 DSO 发布 `x64_win_*` 窗口 → 跨模块调用 trap reason 8 | `dlopen` 的 applet/插件 | open |
| B4 | `AT_BASE`/辅助向量与真实 loader 的差异 | `ld.so` 相关探测 | open |
| B5 | `setjmp/longjmp`（按 jmp_buf 形状识别）已修，但 `sigsetjmp`/`_FORTIFY` 变体未验证 | `awk`/`sh` 深路径 | open |
| B7 | direct 模块从不设置 `%fs`：`arch_prctl(ARCH_SET_FS)` 未生效或未执行，TLS 窗口（kind 2 @ `0x20000000`）64 B 全 0，读 `%fs:0x5c` 的 TLS 变量即 `bad guest address 0x5c width 0x4` | direct 基线 29 条：`printf`/`seq`/`expr`/`bc`/`cal`/`cut`/`diff`/`du`/`od`/`md5sum`/`sha*sum`/`hexdump`/`readlink`/`hush`/`mountpoint`/`expand`/`base32`/`base64`/`getopt` | **closed** — `docs/parity.md` §9.2：这 29 条在 `--backend direct` 的 405/405 里逐字节一致；复现方式不变：`--argv printf` guest 跑 `printf '%s\n' x` |
| B6 | 直出后端没有**模块行**：`--module`/`--rtld`/`--table-base` 与 `--program-module` 只在 IR 路径发射，直出报 `x64lang: --module/--rtld/--table-base describe IR loader metadata (D3)` 并非 0 退出。安装器因此对 DSO/模块安装显式要 `--backend=ir`，整程序仍走 direct；`--backend=direct` 配模块是 exit 2，不静默回退（`docs/x64-installer.md`「后端选择」） | 安装器装 DSO（`dlopen`）、`--program-module` 合并 | open |

## C. 环境一致性缺口（逐字节比较的前提）

| # | 缺口 | 处理 | 状态 |
|---|---|---|---|
| C1 | `/proc`、`/sys`、`/etc` 内容与原生不同 | 原生与 guest 都挂同一份固定 fixture 快照（`--rootfs` 内注入），保证字节一致；不允许靠 normalize 掩盖 | open |
| C2 | TZ/locale | 语料固定 `TZ=UTC`、`LC_ALL=C`、`LANG=C`，两侧同时注入 | open |
| C3 | 时间/pid/随机数 | 时间用 `date -d @0 -u` 这类固定输入；其余在 corpus 里显式 `normalize` + 理由，逐条评审 | open |
| C4 | 终端/宽度（`ls`、`top`、`more`、`vi`） | 非 tty 运行、固定 `COLUMNS=80`；交互类只跑 help 并登记理由 | open |
| C5 | 用户/组、umask、cwd | 两侧都以 uid 0、umask 022、同一 cwd 运行 | open |
| C6 | 网络类 applet（`ping`/`httpd`/`telnetd`/`wget`） | 本机回环 + 固定本地服务；不能确定性复现的只跑 help，并写明理由 | open |

## D. 工具与流程缺口

| # | 缺口 | 处理 | 状态 |
|---|---|---|---|
| D1 | 语料必须覆盖 405/405（生成器断言 `busybox --list` 数量） | `tools/parity/gen-applets.mjs` + `applets.json` | open |
| D2 | 每类不一致先加最小复现再用修 | 每个 PR 必须带 corpus 里的一条新 case | open |
| D3 | 门禁：`suite --all-applets` 必须 405/405 且 0 未解释排除 | 进 `tools/ci/run-node-suites.mjs` | open |
| D4 | ~~默认后端切 `auto` 的前置条件~~ → 默认已切 direct、`auto` 删除（x64lang 42475ad，见 `docs/x64lang-backend-default.md`） | 默认后端 | closed |
| D5 | 性能度量随每次修复更新（端到端时间/尺寸），避免只报编码阶段；x64lang 侧的同一个编号（D5）指 **direct 后端的软 MMU** | corpus 报告带 `timings`；`docs/x64lang-docker-guest.md` §5 现在同时给 direct 与 IR 两条路径的端到端时间/尺寸。direct 不再是 1:1 映射、也不再拒绝 `--soft-mmu`：它把窗口表写进 wasm（导出 `__w_win_table`，u32 count/spare + 24 B 行 `{i64 base, i64 size, i32 host, i32 kind}`，kind 0 scratch/1 镜像/2 RAM/3 mmap/4 brk），宿主按行翻译、`brk/mmap` 从行内 bump 分配 | closed (x64lang 54747b8 + 本次工具/适配器改动) |

## 顺序

1. 合并四个 x64lang 补丁（x87/setjmp、program-module、D2、ALU）→ main 全绿。
2. 接入 405 applet 语料，跑出第一份真实 mismatch 清单，回填本表。
3. 按影响面修仍 `open` 的 A/B 行（A8、B1–B6；A1–A7、A9–A11、B7 已 closed，见上表与
   `docs/parity.md` §9.2）。每个缺口一个补丁 + 差分 fixture + corpus case。
4. 修 C 类环境差异，直到两侧输入完全一致。
5. `suite --all-applets` 405/405 后默认后端已是 `direct`（`auto` 已删除），
   把本表全部行标为 `closed`，附最终证据：命令、计数、时间、尺寸。