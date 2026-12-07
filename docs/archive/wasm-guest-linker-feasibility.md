> **已归档（2026-12-07）**：本文件描述的是wasm32-linux 客户机链接器可行性调查（V4 的最后阻塞，问题仍未闭合），现行文档是 [docs/wasm-linux-alpine-v4-design.md](../wasm-linux-alpine-v4-design.md)。

# wasm32-linux 客户机链接器可行性调查（V4 最后阻塞）

> 本文是**只读可行性调查**（2026-12）。没有改代码、Makefile、既有文档，没有下载
> 工具链，也没有在本次调查中执行构建/回归。所有“实验”章节是**建议的下一步**，
> 不是已完成的验收。结论：V4 仍未达成；本地没有可用的 wasm 版 clang/LLD。
> 关联文档：`docs/wasm-linux-alpine-v4-design.md`、
> `tools/wasm-probe/c6/FINDINGS.md`、`tools/wasm-run/FINDINGS.md`、
> `tools/wasm-c6-compat/check-c6-compile.mjs`。

## 1. 要关闭的阻塞，精确定义

`make check-wasm-core`（Makefile 4570–4600）目前是：

```
WASM_C6      ?= $(C6_ROOT)/tcc/c6        # native x86-64
WASM_CLANG   ?= clang                    # native x86-64
$(WASM_BUILD)/%.ll: %.c6   -> $(WASM_C6) --target=wasm32-unknown-unknown --emit-llvm
$(WASM_BUILD)/c6os.wasm:   -> $(WASM_CLANG) ... $(WASM_LLS)
check-wasm-core: c6os.wasm -> node tools/wasm-run/run-wasm-core.js   # native node
```

`tools/wasm-c6-compat/check-c6-compile.mjs` 已在 `hostExec` 关闭时证明 guest 内
`c6 -c`（真 ELF64 ET_REL x86-64）与 `c6 -ar`（真 archive）可用；但
`c6 file.c -o program` 失败：最终链接要 `crt1.o`/`crti.o`/`libc.a` 并调用
LLVM-IR 链接桩，而 `--target=` 路径调用 `fork/exec` 找 native clang/LLD，guest 里
没有。V4 验收要求：编译器 / make / 链接器都是 wasm32-linux 二进制，guest 内
`c6 file.c -o program` 与完整 `make check-wasm-core` 成功，`hostExec` 关闭，
产物 import 仅 `linux.*`（设计文档 §验收 3）。

## 2. 本地证据（本次实际执行的只读命令）

| 命令 | 结果 |
|---|---|
| `find /home/winger /tmp /opt /usr/local /media/winger/inst_26 -xdev \( -iname '*clang*.wasm' -o -iname '*lld*.wasm' -o -iname '*wasm*clang*' -o -iname '*wasm*lld*' \) -type f ...` | **0 行**：没有任何 wasmized clang / lld / wasm-ld |
| `find /home/winger /tmp /media/winger/inst_26 -xdev -type f -name '*.wasm' \| wc -l` | **454**；逐个按文件名检查，最大的是 `/tmp/c6wasm-probe/c6c.self.*.wasm`（约 45 MB，设计文档记录的 `--emit-c` 自举失败产物）、`git-async.wasm`、`uya-agent.wasm`、`c6.wasm`、WAMR 测试模块，没有 clang/LLD |
| `file /tmp/wasm-alpine/wasi-sdk-29/bin/clang-21 /tmp/wasm-alpine/wasi-sdk/bin/clang-23` | 两者均为 `ELF 64-bit LSB executable, x86-64 ... dynamically linked`（native 宿主二进制，不是 wasm） |
| `command -v clang wasm-ld lld llvm-as` | `/usr/lib/llvm-19/bin/{clang,wasm-ld,lld,llvm-as}`，均 native；`clang --print-targets` 列 `wasm32`/`wasm64`，说明**宿主** clang 能以 wasm32 为输出目标，但不等于能在 guest 内运行 |
| `ls -lh /tmp/build/wasm-c6/c6.wasm /tmp/build/wasm-c6/obj-split/llvm-gen.o` | `c6.wasm` 892102 B；`llvm-gen.o` 181 KB（wasm32-linux 严格编译已成功）。`build-c6.sh` 当前只因符号重复未把 `llvm-gen.o` 放进链接集 |
| `wc -l build/wasm-core/{kernel/tick,port/wasm/c6os_wasm,abi/wasm-linux/wasm_syscall,tests/wasm/wasm_core_main}.ll` | 360 / 4865 / 8780 / 1061 行（另有未进 check-wasm-core 的 `kernel/task.ll` 18062 行）。这些 `.ll` 由 native c6 生成，可作为译文的正确性参照 |
| IR 指令普查（上述 4 个 `.ll`） | 高频指令是 `store/load/getelementptr/alloca/trunc/zext/icmp/br/add/and/xor/shl/ptrtoint/inttoptr/call/ret`；未见 `phi`/`switch`/`invoke`/`module asm`；`wasm_core_main.ll` 有 6 处 `@llvm.memset/@llvm.memmove`；`tick.ll` 有 `<4 x i64> zeroinitializer` 向量 store 与 `@...@` alias。即“受限 IR 子集”确实存在，但不是空集 |
| `ls /home/winger/c6/tcc/*gen.c` | 有 `llvm-gen.c`（含 `l_arch_wasm()`、`wasm32` datalayout、i32 指针处理、无 `module asm`）、`x86_64-gen.c`、`c99-gen.c` 等；**没有**任何 wasm 二进制写出后端 |
| `ls /tmp/wamr` | 本地有 WAMR 源码（`core/iwasm/interpreter`、`wamr-compiler`），可作为“guest 内 wasm 引擎/模块解析器”的潜在积木，但本地没有可供它执行的 clang/lld wasm 模块 |

## 3. 五条路线（ effort / risk 均以本地现有资产为基线）

| 路线 | 需要什么 | Effort | Risk | V4 判定 |
|---|---|---|---|---|
| **(a) 把 clang/LLD 交叉编到 wasm32-linux** | 完整 LLVM C++ 源码 + wasm32 的 libc++/C++ ABI、异常/RTTI、线程、filesystem、mmap 可用实现；本机只有 native clang 与 musl wasm32 sysroot | 数月以上 | **极高**：依赖链远超现有 sysroot，输出模块体积/内存可能压垮 guest | 理论可行，现实不可排期；不建议投入 |
| **(b) 找/用 WASI `clang.wasm` / `lld.wasm` 在 linux-host 下跑** | 先要有这两个 wasm 模块（本地 **0 个**）；还要把 `wasi_snapshot_preview1` import 翻译成 `linux.*`，且 guest 内需 wasm 引擎才能运行它们 | 中高（且以“先有模块”为前提） | **高**：模块不存在；即使找到，import 违反“仅 linux.*”验收 | 单独走不通；可作为 (c)/(d) 的可选加速器，不是主线 |
| **(c) wasm32 C 写最小 wasm 目标汇编/链接器** | c6 目前产出 ELF64 x86-64 目标或**文本 LLVM IR**，没有 wasm 目标文件；可行形态是“受限 LLVM IR 子集 → wasm32 二进制写出器”，并把它链进 guest c6 或在 guest 内作为独立工具运行 | 数周（首个受限子集探针数天～两周） | **中**：IR 子集已量测且窄；难点在向量/alias/intrinsic/隐式调用约定与 libc 启动 | 可行；必须与 c6 的 `-o` 路径集成才能真正满足 `c6 file.c -o program` |
| **(d) 给 c6 增加专用 wasm32 代码生成目标** | 在 c6 现有 TCC 后端框架里加 `wasm-gen.c`（或把 (c) 的 IR→wasm 写出器接到 LLVM 后端出口）；`llvm-gen.c` 已具备 `l_arch_wasm()`/i32 指针/无模块级 asm；交叉编到 wasm32-linux 沿用 `build-c6.sh` 模式 | 数周～数月（全 C99 语义）；首个探针同 (c) | **中高**：函数指针 `call_indirect`、varargs、64 位运算、浮点、构造器都要重做；但消除了“外部后端”这一依赖 | **最可能真正关闭阻塞**：guest `c6` 自己写出 `.wasm`，无需 clang/LLD |
| **(e) 保留 native 链接器，走有界、显式非 V4 桥** | 用 `hostExec`/native `clang` 完成最终链接 | 极小 | 低（但语义上不可接受） | **明确不是 V4**；只能当 V2/V3 过渡或调试参照，验收必须关闭 |

## 4. 推荐：目标选 (d)，第一步用 (c) 的 IR→wasm 探针降风险

理由：

1. (a)/(b) 在本地没有可落地的输入资产，(e) 违反验收语义；不值得作为主线。
2. (d) 是唯一能让验收命令 `c6 file.c -o program` 在 guest 内**原地成功**的形态：
   c6 自身既是编译器又是写出器，不需要 guest fork/exec 外部 clang，也不需要
   guest 内再跑一个 wasm 引擎。
3. 现有 `llvm-gen.o` 已能在 wasm32-linux 下严格编译，`--target=wasm32-unknown-unknown`
   的 IR 已被 native clang+wasm-ld 验证可产出合法 wasm（见 `tools/wasm-run/FINDINGS.md`）。
   因此先用“最小 IR→wasm 写出器”验证 guest 端可独立产出模块，是把 (d) 的风险
   切成可判定的小块；之后再决定把写出器接进 c6 的 `-o` 路径还是新写 TCC 后端。
4. 诚实边界：探针成功只证明“guest 能把一段受限 IR 变成合法 wasm”，**不等于**
   `make check-wasm-core` 已在 guest 内跑通；完整 C99/启动库/import 约定仍需追加工作。

## 5. 第一步实验（建议；本次未执行）与精确成功判据

**输入**：`/min.c6` 为 `int main(void) { return 42; }`。
**步骤（全部在 `linux-host.mjs`、`hostExec` 关闭下运行，native clang/wasm-ld 仅可作为离线 oracle）**：

1. 用 `tools/wasm-c6-compat/build-c6.sh` 的严格链接配方另出一个变体：把链接集里的
   `x86_64-gen.o` 换成 `llvm-gen.o`（保留 `llvm-link.o`/`fork` ENOSYS shim），
   验证 imports 仍恰好是 `linux.syscall`/`linux.get_thread_area`。
2. guest 内 `c6 --target=wasm32-unknown-unknown -nostdlib -c /min.c6 -o /min.ll`。
3. guest 内运行新的 wasm32-linux 写出器
   `wasm-ll-link.wasm /min.ll -o /min.wasm`（首版只接受 §2 量测的 IR 子集：
   `alloca/load/store/getelementptr/trunc/zext/sext/icmp/add/sub/and/or/xor/shl/lshr/br/ret/call`
   与常量全局；不支持的指令必须**明确报错**，不能静默产出假 wasm）。
4. 宿主只做验证（与 `run-wasm-core.js` 同角色）：`WebAssembly.validate(bytes)`、
   读 imports/exports、经 `linux-host.mjs` 提供 `linux.*` import 后调用导出函数。

**精确成功判据（缺一不可）**：

- `/min.wasm` 头 8 字节 `00 61 73 6d 01 00 00 00`，`WebAssembly.validate() === true`；
- `WebAssembly.Module.imports()` 的每一项都属于
  `{linux.syscall, linux.get_thread_area}`；**不出现** `wasi_snapshot_preview1`、
  `env.*`、其他未声明模块；
- exports 含 `memory` 与可调用的 `main`（或明确命名的导出包装），调用返回整数 **42**；
- 上述 2、3 步在 `hostExec` 关闭下退出 0，且没有 native `clang`/`wasm-ld` 被调用
  （宿主 harness 用受限 PATH/记录子进程证明）；
- 当 IR 含不支持指令时写出器以非 0 退出并打印指令名，不得“假成功”。

离线 oracle（非验收步骤）：`clang --target=wasm32-unknown-unknown -nostdlib
-Wl,--no-entry -Wl,--export=main -o /tmp/min-ref.wasm /min.ll`，对照其 exports/imports
与执行结果；这一步可以在宿主做，但不得计入 V4。

## 6. 探针通过后仍然剩余（不得提前宣布 V4）

1. 把写出器接进 c6 的 `-o`/链接路径（或完成 `wasm-gen.c`），使 guest 内
   `c6 file.c -o program` 直接写 `.wasm`；`-c`/`-ar` 现有 x86 路径需能与 wasm 路径
   共存或按 target 切换。
2. 覆盖 `check-wasm-core` 全部 6 个 `.ll`（约 16.7k 行有效 IR）：向量 store、
   alias、`llvm.memset/memmove`、函数指针/间接调用（wasm `call_indirect` + 类型段）、
   构造器（`llvm.global_ctors` 只在首次调用导出函数时执行，见 P0 FINDINGS 约束②）、
   64 位常量/指针布局（约束③）。
3. 提供 guest 内可消费的启动与 libc 子集：把 `env.c6_wasm_*`、`env.memset` 等
   现有 host import 改写成 `linux.syscall` 上的 shim，否则模块 import 不满足
   “仅 `linux.*`”；`crt1.o`/`crti.o` 不再从宿主文件系统取。
4. 把 Makefile 的 `WASM_C6`/`WASM_CLANG` 改成 guest wasm 二进制路径，并让
   `WASM_NODE` 验证器也变成 wasm32-linux（设计文档验收 3 的“guest 内验证器”）；
   WAMR 的 C 解析器是可研究积木，但本地没有现成 wasm 化成品。
5. 全链验收：`hostExec` 关闭、以 guest `git clone → guest make → guest c6 → guest
   linker → guest validator` 跑完 `make check-wasm-core`，产物
   `build/wasm-core/c6os.wasm` 存在且可执行；现有 V4 clone→make→宿主检查链
   （`make check-wasm-v4`）仍须保持 PASS。
6. 诚实保留：无 COW fork、无真实信号/futex/dlopen/PTY、64 位指针 ABI 不在范围；
   若某步退回 `hostExec` 或 native clang，报告必须标注为非 V4。

## 7. 一句话结论

本地**没有** wasmized clang/LLD；把 clang/LLD 编到 wasm32-linux 或指望 WASI
`clang.wasm` 在短期内都不可落地。关闭最后阻塞的现实路径是：先在 guest 内证明
“受限 LLVM IR → 合法 wasm（仅 `linux.*` import、导出可调用）”，再把该写出能力
集成进 c6 的 wasm32 目标；在那之前 `c6 file.c -o program` 和完整 guest
`make check-wasm-core` 仍应报告为未达成。
