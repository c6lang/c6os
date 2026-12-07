> **已归档（2026-12-07）**：本文件描述的是x86_64 → wasm32 静态 AOT 的有界 spike 结论，现行文档是 [docs/x64lang-wasm-backend.md](../x64lang-wasm-backend.md)。

# x86_64 → wasm32 静态 AOT 可行性 spike

> 状态：**有界可行性 spike，本机实测**（2026-12）。
> 结论先说：在**静态、无 libc、地址 < 4 GiB、指令子集有界**的条件下，
> x86_64 机器码可以离线（AOT）翻译成 LLVM IR，再由 LLVM 19 生成 wasm32，
> 在 Node 里用最小 syscall shim 正确运行。**这不等于完整 Alpine 已经能跑，
> 也不是“把官方 .apk 丢进 AOT 编译器”就能得到的东西。**
>
> 本文所有“已验证”都对应本机真实执行过的命令；“未构建/未验证”会明确标注。
> 不把“查到了项目”当成“验证能跑”。

关联资产：`tools/x86-aot-spike/`（脚本、最小 demo、RetDec 产物）。
关联背景：`docs/archive/wasm-guest-linker-feasibility.md`、
`docs/wasm-linux-abi-coverage.md`（当前“重编源码到 wasm32-linux”主线）。

## 0. 四问四答

| 问题 | 短答 | 本机证据 |
|---|---|---|
| x86_64 能不能翻译成 wasm？ | **有界可以**。静态 ET_EXEC、无 libc、地址放得进 4 GiB、指令子集受限时，两条真实路径都产出了可执行 wasm。通用 x86_64 程序还不行。 | RetDec v5.0 的 LLVM IR → wasm32 → Node，打印正确字符串；手写有界 lifter 直接 lift 11 条/10 条指令 → wasm，输出与退出码和 native/qemu 一致。 |
| x86 翻译器需要模拟器吗？ | **不需要“取指-译码-执行”的模拟器主循环**；需要的是指令语义（decoder + 每条指令的 IR 语义）、内存模型、ABI/syscall shim。遇到 AOT 时未知的代码（JIT、自修改、运行时 dlopen）才需要解释器/JIT 兜底，那是 emulator 组件，不是整个方案。 | 手写 lifter 没有 guest CPU 循环，只做静态 decode→IR；RetDec 也没有在运行 wasm 时模拟 x86。 |
| 性能会和模拟器一样吗？ | **不会**。本机 100M 次循环：AOT wasm 69.6 ms，native 37.6 ms，`qemu-x86_64` 349.9 ms；AOT 约为 native 的 1.85×，qemu 约为 native 的 9.31×。启动场景受 Node/QEMU 进程开销影响，不能直接比。 | `bench.py` 的中位数，见 §4.3。 |
| 可以试静态 AOT 吗？ | **已经试了，且 PASS**。但 PASS 的范围是 9–11 条指令的静态 guest，不是 BusyBox/Alpine。 | `build_and_verify.sh` 与 `retdec/build_and_run.sh` 均退出 0；输出、退出码已对照。 |

**明确没做到的事**：没有构建 `llvm-mctoll`/Remill/rev.ng；没有跑动态链接、
SSE/x87、TLS、信号、线程、`/proc`、`dlopen`；没有跑完整 BusyBox；
没有跑完整 Alpine 官方包。

---

## 1. 范围、环境、判定口径

### 1.1 环境

| 项 | 值 |
|---|---|
| 主机 | Linux 6.12.65-amd64-desktop-rolling x86_64，glibc 2.38 |
| CPU | Intel Xeon E5-2696 v4 @ 2.20 GHz（44 线程） |
| 内存 | 62 GiB 总量（本次构建时约 8 GiB 可用） |
| 编译器 | gcc 12.3.0；clang 19.1.4（Deepin）；wasm-ld 19.1.4 |
| Node | v24.13.1 |
| QEMU | qemu-x86_64 8.2.0（Debian/Deepin 打包） |
| Python | 3.12.11；capstone 5.0.7（pip 安装） |
| 参考工具 | RetDec v5.0 Linux 预编译包（2022-12-08，commit `53e55b4b26e9b843787f0e06d867441e32b1604e`，tarball 189,259,788 B） |
| 网络 | 仅用于下载 RetDec release 与上游源码/README；demo 本身不联网 |

### 1.2 判定口径

- **PASS**：脚本真实执行，产物真实运行，输出/退出码可对照。
- **未验证**：只读了上游 README/源码/构建要求，没有构建或运行。
- 本文不把“LLVM 19 能解析某种 IR”外推成“某工具支持 LLVM 19”。
- 性能数字是单机、单次会话的中位数，用于数量级判断，不是基准测试。

---

## 2. 工具链调研结论

### 2.1 结论表

| 工具 | 本机可用性 | LLVM 19？ | 许可证 | 动态链接 / 自修改 | 性能预期 | 本次实测 |
|---|---|---|---|---|---|---|
| **RetDec v5.0**（预编译） | ✅ 直接运行 | ❌ 自带 LLVM 8.0.0（`llvm-mc (based on LLVM 8.0.0)`）；产物是旧式 typed-pointer IR | MIT | 静态 ELF 最成熟；动态 ELF 需要 libc 签名/插件（本机对 GCC 12.3 警告无匹配插件）；**不是执行引擎**，自修改代码不处理 | 反编译耗时，不是运行性能；busybox 1.1 MB 在 240 s 内未完成 | **跑通**：hello → C/.ll → wasm32 → Node，输出正确 |
| **llvm-mctoll**（master） | ❌ 未构建 | ❌ 必须作为 LLVM 树内工具构建，pin 在 LLVM 16 dev commit `8dfdcc7b`（2022-11-17）；不能拿系统 LLVM 19 直接编 | Apache-2.0 WITH LLVM-exception | README 表：x86_64-linux 支持 VarArgs/FuncProto/StackFrame/JumpTables/SharedLibs；C++ 不支持；SIMD（SSE/AVX/Neon）不能 raise | AOT IR，质量取决于覆盖率；未验证 | 只做源码/README 核查；未构建 |
| **Remill**（master） | ❌ 未构建 | ⚠️ README 要求 LLVM 15+；未验证 19；superbuild 默认还会拉 XED、sleigh(Ghidra)、glog、gtest 等 | Apache-2.0 | 逐指令 lift 成 LLVM bitcode，支持 x86/amd64（含 AVX/AVX512）；不提供 Linux 动态链接/系统调用运行时 | 语义库很重；未验证 | 只做依赖/构建成本核查；未构建 |
| **rev.ng** | ❌ 未构建 | ⚠️ 未验证 | GPLv2（整体；部分文件 MIT） | 完整二进制分析/反编译框架，基于 LLVM+QEMU；理论覆盖动态代码，但构建量最大 | 未验证 | 只读 README；未构建 |
| **qemu-x86_64 8.2.0** | ✅ 直接运行 | N/A | GPLv2 | **动态翻译器**，能跑本 spike 的 busybox/hello；不是 wasm AOT | 本机 100M 循环 349.9 ms（native 37.6 ms） | 仅作参考基准，明确标注“模拟器/动态翻译器，不是 AOT” |
| **本 spike 手写 lifter** | ✅ 跑通 | ✅ 产出 LLVM 19 可编译 IR | 仓库 Apache-2.0 | ❌ 不做 calls/PIE/relocations/SSE/x87/TLS/间接跳转/自修改 | 100M 循环 69.6 ms（native 37.6 ms，qemu 349.9 ms） | **PASS**，见 §4 |

### 2.2 RetDec v5.0：真实跑通的那条路

RetDec 是 decompiler，不是“x86 模拟器”。它的管线是
`bin2llvmir`（机器码 → 带指令地址的 LLVM IR）→ `llvmir2hll`
（高层化/优化，并从同一 IR 生成 C）。RetDec CLI 还会把后端 IR 写成
`.ll`/`.bc`（`retdec-decompiler.cpp` 里的 `setOutputLlvmirFile`/
`setOutputBitcodeFile`）。**我们拿到的 `.ll` 是这个反编译管线的后端 IR
（已高层化、寄存器已折叠，仍保留 `!insn.addr`），不是 clang 把 C 重新编译
出来的产物，也不是原始逐指令、为 wasm 运行准备的低层 IR**。这一点必须说清楚。

本机操作（真实命令）：

```sh
# 下载/解包官方预编译 release（189 MB）
curl -L -x http://127.0.0.1:2334 -o retdec.tar.xz \
  https://github.com/avast/retdec/releases/download/v5.0/RetDec-v5.0-Linux-Release.tar.xz
tar -xf retdec.tar.xz

# 输入：gcc 12.3 生成的静态、无 libc、x86_64 hello（raw write/exit syscall）
retdec-decompiler --silent -o hello_nosys.c hello_nosys
```

产物（实测）：

```
hello_nosys.bc   hello_nosys.c   hello_nosys.config.json
hello_nosys.dsm  hello_nosys.ll
```

RetDec 生成的 C（`hello_nosys.retdec.c`，608 B）：

```c
int64_t _start(void) {
    __asm_syscall(1, "hello from statically lifted x86_64\n", 36);
    return __asm_syscall(0, NULL, 0);
}
```

RetDec 生成的 LLVM IR（`hello_nosys.retdec.ll`，700 B，节选）：

```llvm
@global_var_402000 = constant [37 x i8] c"hello from statically lifted x86_64\0A\00"

define i64 @_start() local_unnamed_addr {
dec_label_pc_401000:
  %0 = call i64 @__asm_syscall(i64 1,
        i8* getelementptr inbounds ([37 x i8], [37 x i8]* @global_var_402000, i64 0, i64 0),
        i64 36)
  %1 = call i64 @__asm_syscall(i64 0, i8* null, i64 0)
  ret i64 %1
}

declare i64 @__asm_syscall(i64, i8*, i64) local_unnamed_addr
```

把它变成 wasm 的关键步骤（真实执行）：

1. 把 `target datalayout` 从 `p:64:64` 改为 wasm32 的 `p:32:32`；
   LLVM 19 的文本解析器会把旧式 `i8*` typed pointer 自动升级成 opaque pointer。
2. 补一个最小 `__asm_syscall` shim（`retdec/syscall_shim.ll`）：
   把 `(1, ptr, len)` 映射到宿主 `syscall(1, 1, ptr, len)`，其余返回 0。
3. 编译并运行：

```sh
clang --target=wasm32 -O2 -nostdlib \
  -Wl,--no-entry -Wl,--export=_start -Wl,--allow-undefined -Wl,--export-memory \
  hello_nosys.wasm32.ll syscall_shim.ll -o hello_nosys.retdec.wasm

node tools/x86-aot-spike/run_wasm.mjs \
  --wasm .../hello_nosys.retdec.wasm \
  --manifest tools/x86-aot-spike/retdec/manifest.json
# stdout: hello from statically lifted x86_64
```

本仓库的 `tools/x86-aot-spike/retdec/build_and_run.sh` 可一键复现（不需要安装 RetDec，
`.c`/`.ll` 已作为证据归档）：

```sh
$ ./retdec/build_and_run.sh
PASS: RetDec v5.0 IR -> wasm32 printed: hello from statically lifted x86_64
```

**但这里有一个重要的语义缺口，必须记录**。用三个极小的裸 syscall 程序探测
RetDec 对 `syscall` 的建模：

| 输入（x86_64） | RetDec 生成的 C |
|---|---|
| `rax=60, rdi=42, rsi=rdx=0`（exit 42） | `__asm_syscall(42, 0, 0)` |
| `rax=1, rdi=1, rsi="ABC\n", rdx=4`（write） | `__asm_syscall(1, "ABC\n", 4)` |
| `rax=16, rdi=7, rsi=8, rdx=9` | `__asm_syscall(7, 8, 9)` |

结论：RetDec 把裸 `syscall` 建模成 `__asm_syscall(rdi, rsi, rdx)`，
**丢掉了 `rax` 里的系统调用号**，而且只保留三个参数。对“直接用 syscall 的
静态程序”，它生成的是可读的 C/IR，但不是可直接执行的语义；
本 spike 的 wasm 能打印正确字符串，是因为第一个调用的 `rdi=1` 恰好被我们的
shim 当作 fd；第二个调用 `(0, NULL, 0)` 被 shim 返回 0，然后 `_start` 正常返回。
**这不是通用 syscall 翻译，也不是 ABI 恢复。**

其他实测事实：

- RetDec 对 GCC 12.3 静态 hello 有 `No matching plugins found for 'GCC 12.3.0'` 警告；
  它靠启发式识别 libc/编译器。
- 对**完整的 busybox-static（1,131,168 B，stripped）**：
  `retdec-decompiler --timeout 240` 未完成，`timeout after: 240 seconds`；
  已产出 `busybox.ll` **35 MB**、`busybox.bc` 9.4 MB、`busybox.dsm` 19 MB，
  `busybox.c` 为 0 字节。这不是“不能分析”，而是“规模已经远离一次性 spike”。

### 2.3 llvm-mctoll：为什么本次没构建

上游事实（`README.md`、`llvm-project-git-commit-to-use.txt`、源码）：

- 定位：把 x86-64/Arm32 Linux ELF **AOT raise 成 LLVM IR**。
- 构建方式：必须把 `llvm-mctoll` 放进 LLVM 源码树的 `llvm/tools/llvm-mctoll`，
  用 `LLVM_TARGETS_TO_BUILD="X86;ARM"` 构建**整棵 LLVM 16 dev 源码**
  （pin：`8dfdcc7b7bf66834a761bd8de445840ef68e4d1a`，2022-11-17）；README 明确说
  换 LLVM 版本可能构建失败。
- **不支持系统 LLVM 19**：它不是 `find_package(LLVM)` 之外挂工具，而是 LLVM tree 内工具；
  本机只有 `llvm-19-dev`，不能直接产出 `llvm-mctoll`。
- 能力边界（README 表）：x86_64-linux 支持 VarArgs、FuncProto、StackFrame、
  JumpTables、SharedLibs；**C++ 不支持**；**SIMD（SSE/AVX/Neon）不能 raise**，
  建议输入用 `-mno-sse` 编。源码里 `X86::SYSCALL` 在
  `X86AdditionalInstrInfo.cpp` 标成 `{0, Unknown}`（这是源码级观察，不是运行验证），
  说明裸 syscall 也不是它的强项。
- 许可证：Apache-2.0 WITH LLVM-exception。

**未构建的原因**：本机需要拉取/构建整棵 LLVM 16 源码树（源码数 GB、构建产物更大；
本机当前只有约 8 GiB 可用内存，`-j` 要收紧），属于小时级构建；这超出本次
“有界 spike”的时间盒。**这里没有实测失败，只是没有把它算进已验证集合。**

### 2.4 Remill：为什么本次没构建

上游事实（README、`CMakeLists.txt`、`docs/DEPENDENCIES.md`）：

- 定位：把 AArch64/SPARC/x86/amd64（含 AVX/AVX512）机器码逐指令翻译成
  **LLVM bitcode**；它是“指令语义库”，不是 Linux ABI 运行时。
- 依赖：LLVM 15+、Clang 15+、Intel XED、glog、gflags、gtest、Ghidra sleigh、
  CMake 3.21+、Ninja；默认 superbuild 会自己构建 LLVM，也可
  `USE_EXTERNAL_LLVM=ON` 用系统 LLVM。
- 许可证：Apache-2.0。
- **LLVM 19 是否兼容未验证**：README 只写 LLVM 15+；没有针对 19 的实测。

**未构建的原因**：superbuild 的依赖栈（LLVM + XED + sleigh + …）体量大，
且即便构建成功，得到的是一堆指令语义 bitcode，仍需要自己写 Linux syscall/
内存/TLS/信号运行时。本次没有足够时间盒验证，因此不把它列为“可用”。

### 2.5 rev.ng：只做了资料核查

- 上游定位：基于 LLVM + QEMU 的二进制分析/反编译框架，含完整反编译器。
- 许可证：整体 GPLv2（部分文件 MIT）。
- 未构建/未实测；它的体量和 QEMU/LLVM 依赖不适合本间谍式 spike 的时间盒。

---

## 3. 直接 AOT 路径：手写有界 lifter

为了避免把 RetDec 的高层后端 IR 当成“原始指令 lift”，仓库里另放了一个
**故意的、很小的** x86_64 → LLVM IR lifter，用来验证最直接的 AOT 流水线：

```
静态 ELF → 解析 PT_LOAD/entry → capstone 解码 → 每条指令展开成 LLVM IR
         → LLVM 19 编译为 wasm32 → Node + syscall shim 运行
```

### 3.1 支持的边界（硬错误，不静默）

- 输入：`ET_EXEC` 静态 x86-64；PT_LOAD 窗口 < 4 GiB 且 ≤ 16 MiB（本 spike 的嵌入上限）。
- 指令：`mov/movabs`、`lea`（RIP-relative 或绝对地址）、`add/sub/inc/dec/xor/and/or/cmp/test`、
  直接 `jcc/jmp`、`syscall`、`ret`、`nop`、`endbr64`。
- 内存操作数：只允许无 base/index 的绝对地址，或 RIP-relative；且落在嵌入窗口内。
- **不支持**：`call`、PIE/relocation、SSE/x87、segment（fs/gs/TLS）、base/index 寄存器寻址、
  间接跳转、自修改代码、信号、线程。
- 寄存器/flag：16 个 GPR 用 alloca 建模；算术后显式物化 ZF/SF/CF/OF（不实现 AF/PF，
  因此 `jp/jnp` 报错）。32 位写零扩展；8/16 位写保留高位；未实现 `ah/bh/ch/dh`。
- guest 内存：一个 `@guest_mem` 全局字节数组；`load/store` 都标 **volatile**，
  因为这块内存与宿主共享。

### 3.2 真实命令与结果

```sh
$ PYTHON=/tmp/aotvenv/bin/python PROBE_BIN=/tmp/x86aot/bin/busybox.static \
    tools/x86-aot-spike/build_and_verify.sh
...
lifted 11 instructions (11 decoded), window 8229 bytes, -> build/hello_x86_64.ll
lifted 10 instructions (10 decoded), window 8208 bytes, -> build/sumloop_x86_64.ll
...
  wasm hello stdout: hello from statically lifted x86_64
  wasm sumloop exit: 128 (matches native)
...
PASS: static x86_64 -> LLVM IR -> wasm32 AOT spike (bounded instruction subset)
```

产物：

| 输入 | x86_64 指令数 | wasm 大小 | 运行结果 |
|---|---:|---:|---|
| `hello_x86_64`（gcc 12.3，无 libc） | 11 | 662 B | 打印 `hello from statically lifted x86_64\n`，退出 0 |
| `sumloop_x86_64`（100M 次 add/store/dec/jne） | 10 | 812 B | 退出码 128，与 native/qemu 一致 |

hello 的 guest 指令流（`objdump -d`）：

```
401000: b8 01 00 00 00    mov eax,0x1
401005: be 00 20 40 00    mov esi,0x402000      ; msg
40100a: ba 24 00 00 00    mov edx,0x24
40100f: 48 89 c7          mov rdi,rax
401012: 0f 05             syscall
401014: 31 d2             xor edx,edx
401016: b8 3c 00 00 00    mov eax,0x3c
40101b: 48 89 d7          mov rdi,rdx
40101e: 48 89 d6          mov rsi,rdx
401021: 0f 05             syscall
401023: c3                ret
```

它被 lift 成 LLVM IR 后（节选，`-O2` 优化前）：

```llvm
define void @_start() {
entry:
  %rax = alloca i64
  ...
  br label %L401000
L401000:
  %t1 = zext i32 1 to i64
  store i64 %t1, ptr %rax
  br label %L401005
...
L401012:
  %t12 = call i64 @syscall(i64 %t5, i64 %t6, i64 %t7, i64 %t8, i64 %t9, i64 %t10, i64 %t11)
  store i64 %t12, ptr %rax
...
L401023:
  ret void
}
```

Node 宿主把系统调用变成 imports：

```js
env.syscall(nr, a1, a2, a3) {
  if (nr === 1n)  { /* read guest bytes, append to stdout */ }
  if (nr === 60n || nr === 231n) throw new GuestExit(code);
  if (nr === 12n) return 0x20000000n;   // brk
  return -38n;                          // ENOSYS
}
```

### 3.3 计时（真实中位数）

环境见 §1.1；native/qemu 包含**进程启动**，wasm 为**进程内**（module 只编译一次，
每次迭代 new Instance + 执行）。hello 一行因此不是完全同口径；loop 一行中循环占绝对主导。

| workload | native x86_64 | qemu-x86_64 | AOT wasm | wasm/native | qemu/native |
|---|---:|---:|---:|---:|---:|
| hello（单次运行，含 spawn） | 0.301 ms | 10.298 ms | 0.086 ms* | 0.29× | 34.26× |
| sumloop（100M 次迭代，进程内） | 37.6 ms | 349.9 ms | 69.6 ms | 1.85× | 9.31× |

\* wasm hello 是 300 次进程内 instantiate+run 的中位数；Node 整进程的中位数是
**36.1 ms**（Node 启动占主导）。所以“启动更快”只在模块已加载、同一宿主进程内成立；
跨进程比较时 wasm 反而被 Node 启动拖慢。样本数：hello 30/20，loop 5/3。

**一个重要发现（LLVM 优化器会吃掉 guest 逻辑）**：最初的 sumloop 只把
trip-count 从 `.data` 以 volatile 读入，循环体没有副作用。`clang -O2` 直接把
100M 次循环替换成等差求和闭式：

```llvm
%t2 = load volatile i64, ptr ...
%0 = add i64 %t2, -1
%1 = mul i64 %0, %0
%2 = add i64 %t2, 8589934590
%3 = mul i64 %0, %2
%4 = lshr i64 %3, 1
...
```

结果 wasm “跑完 100M 次”只用 **0.089 ms**，退出码还是 128。这不是性能，
是优化器把循环消掉了。后来在循环体里加 `store volatile` 到 guest `.data`，
LLVM 才保留 8× 展开的真实循环，得到上表的 69.6 ms。
这直接说明：**AOT 之后的内存必须按“与宿主共享、外部可观察”建模**；
否则编译器可以基于嵌入镜像做常量折叠，改变时序甚至语义。

### 3.4 边界实测：busybox-static

```sh
$ python3 lift_x86_64_to_llvm.py busybox.static --out-ll busybox.ll ...
lift_x86_64_to_llvm: ERROR: 0x4038e1: jmp target 0x4bede0 outside the decoded entry function
```

busybox 的入口（`e_entry=0x4038b1`）：

```
4038b1: 48 31 ed              xor    rbp,rbp
4038b4: 48 89 e7              mov    rdi,rsp
4038b7: 48 8d 35 ...          lea    rsi,[rip+...]
4038be: 48 83 e4 f0           and    rsp,0xfffffffffffffff0
4038c2: e8 00 00 00 00        call   0x4038c7        ; 不支持 call
...
4038e1: e9 fa b4 0b 00        jmp    0x4bede0        ; 目标在已 decode 区外
```

入口块同时出现了 `call`、栈上 `and`、后续的 `rsp` 相对访存和跨函数 `jmp`；
本 lifter 的“单入口线性 decode”在 0x4038e1 处判定目标越界。
这是**有界 lifter 的真实边界**，不是 busybox 本身“不能翻译”的证明。

---

## 4. 语义与性能：AOT 的真实难点

### 4.1 寄存器、flags、内存

- x86-64 有 16 个 GPR + RIP + RFLAGS；wasm 只有 local/全局变量，**没有 flags**。
  每条影响 flags 的指令都必须显式算出 ZF/SF/CF/OF/AF/PF，或者做 lazy flags；
  `adc/sbb/cmov/setcc/jcc` 都依赖它。本 lifter 只做了 ZF/SF/CF/OF。
- 32 位写零扩展、8/16 位写保留高位；`ah/bh/ch/dh` 需要单独拆字节；
  `movzx/movsx`、`cdqe/cqo` 等也要逐条实现。
- 内存：x86 小端、允许非对齐；wasm linear memory 也是小端、允许非对齐，这部分容易。
  难的是地址空间（§4.5）、段寄存器/TLS（§4.4）、原子/内存序（x86 TSO vs wasm）。
- 本 lifter 把 guest 内存做成宿主共享的 volatile 字节数组；真实实现还要处理
  mmap/mprotect/mremap、W^X、guest 指针与宿主指针的边界检查。

### 4.2 SSE / x87 / 浮点

- wasm 有 f32/f64 和 SIMD128，但 x86 的 SSE 有 MXCSR 舍入/异常标志、
  denormal、NaN 位模式、`movmskps`、`cvttss2si` 等大量细节；x87 还有 80-bit
  扩展精度、register stack、FPU 控制字/状态字。逐条精确模拟是另一个项目。
- 现实证据：`llvm-mctoll` README 明确写 SIMD 不能 raise，建议输入用 `-mno-sse`；
  glibc 的 `memcpy/strlen`、busybox 的部分代码会走 SSE。
- 因此“把 busybox lift 成 wasm”不是只补几条指令，通常要处理一整个浮点/SIMD 语义面。

### 4.3 动态库、relocation、dlopen、JIT、自修改

- 静态 ET_EXEC 最简单：地址在链接时固定，本 spike 只做这种。
- 动态 ELF 需要：加载器、PT_DYNAMIC、GOT/PLT、符号解析、重定位、
  init/fini arrays、TLS、IFUNC、版本符号。wasm 的链接模型是构建期静态链接
  （或尚未普及的动态链接提案），没有现成的 Linux `ld.so`。
- `dlopen`：AOT 模块里没有“把新 ELF 映射进来并解析符号”的机制；
  要么提前把插件也 AOT 并做静态符号表，要么在 wasm 里跑一个解释器。
- JIT/自修改代码：AOT 产物是固定代码；运行时写出的新指令没有对应 wasm 函数。
  必须加解释器/动态翻译兜底 + 代码缓存失效，否则只能拒绝。
- RetDec/mctoll 能做一部分“分析”，但“分析出 C/IR”不等于“能执行动态链接程序”。
  RetDec 本机对 GCC 12.3 的 `No matching plugins found` 警告就是现实提醒。

### 4.4 syscall、signal、TLS、/proc、线程

- syscall：wasm 没有 Linux syscall 指令；必须 import 宿主函数，
  把 x86-64 的 `rax/rdi/rsi/rdx/r10/r8/r9` 按 Linux ABI 转成宿主调用。
  这层不是 LLVM 提供的。RetDec 的实际输出证明它连 `rax` 的号都没保留；
  mctoll 源码把 `X86::SYSCALL` 标成 Unknown；Remill 只给指令语义，不给 syscall 层。
- signal：x86 的信号帧、`rt_sigreturn`、altstack、异步打断、syscall restart；
  wasm 没有异步信号。要么宿主注入协作式检查点，要么解释器逐条检查。
- TLS：x86-64 用 `fs` 基址；wasm 没有段寄存器，必须把 TLS 访问改写成
  “线程基址 + offset”，并实现 `arch_prctl`/`set_thread_area` 等。
- `/proc`、`/sys`、`/dev`：不是翻译问题，是运行时必须提供的文件系统/内核接口；
  BusyBox 和 apk 都依赖。
- 线程：clone/futex/atomics；wasm threads 有 shared memory + atomics，
  但和 x86 的 TSO、futex 语义、信号交互仍需适配。

### 4.5 64 位地址空间 → wasm32

- x86_64 指针是 64 位；wasm32 linear memory 只有 32 位地址（最大 4 GiB）。
  本 spike 能成立，是因为：
  - 静态非 PIE ELF 的 text/data 在 0x400000 起，远小于 4 GiB；
  - 没有 mmap 到高地址、没有大堆、没有 64 位指针逃逸。
- 通用方案需要 **wasm64/memory64**（运行时支持、工具链覆盖要另测；本 spike 没测），
  或者做“guest 地址 → 宿主线性内存”的沙箱映射（每次访存加 base/边界检查，
  性能与语义都变复杂）。
- 这也是“完整 Alpine”最硬的结构性障碍之一：动态加载器/大堆/mmap 很容易越过 4 GiB。

### 4.6 AOT vs 解释器/动态 JIT

| 维度 | AOT（本 spike） | 动态翻译（QEMU/TCG） | 解释器 |
|---|---|---|---|
| 运行前 | 离线 decode→IR→wasm | 运行时按块翻译 | 运行时逐条解释 |
| 自修改/JIT | 不支持（除非解释器兜底） | 可处理（需代码缓存失效） | 天然可处理 |
| 未知代码/dlopen | 不支持（除非预翻译/兜底） | 可处理 | 可处理 |
| 性能 | 可接近 native（本例 1.85×） | 本机 9.31× native | 通常更慢 |
| 启动 | 模块编译/实例化成本 | 翻译缓存/启动成本 | 低 |
| 语义风险 | 静态假设 + 优化器假设（volatile） | 需精确建模 | 需精确建模 |

结论：AOT 和模拟器不是“性能一样”的替代品，而是不同取舍。AOT 快，但静态假设多；
动态翻译/解释器慢，但能处理运行时才出现的代码。

### 4.7 为什么“完整 Alpine 官方包”不是 AOT 一次编译就能得到

1. **官方包是动态链接的**：Alpine 的 BusyBox、apk-tools 等是 musl 动态 ELF
   （PIE/共享库），不是一个静态二进制；需要动态加载器、GOT/PLT、重定位、
   TLS、符号版本。
2. **规模**：一个 1.1 MB 的 busybox-static，RetDec 在 240 s 内都没走完
   反编译，产出 35 MB IR；完整 Alpine userland（busybox + apk + musl +
   libcrypto + zlib + shell + …）是多个数量级。
3. **运行时面**：syscall、signal、TLS、线程/futex、mmap、`/proc`、ioctl、
   网络、时间、随机数——这些不是“翻译几条指令”，而是 Linux ABI 运行时。
   本 spike 的 shim 只实现了 write/exit/brk。
4. **动态代码**：JIT、自修改、运行时 dlopen 的插件，AOT 无法提前翻译；
   需要解释器/动态翻译兜底。
5. **地址空间**：64 位 guest 地址 > 4 GiB 在 wasm32 下不可表示；
   需要 wasm64 或沙箱映射。
6. **优化器语义**：AOT 后 LLVM 会基于嵌入数据做优化；本 spike 已经遇到
   “100M 循环被闭式化”的情况。真实运行时必须把 guest 内存/外部状态建模成
   volatile/opaque，否则会改变程序行为。

因此，**“完整 Alpine 已经能跑”不是本 spike 的结论，也不应由这条路线承诺。**

---

## 5. 对完整 Alpine 路线的建议

| 路线 | 能得到什么 | 代价/风险 | 建议 |
|---|---|---|---|
| **AOT 静态 BusyBox（单命令）** | 不修改源码，选一个静态二进制 + 指令子集 + syscall shim 就能在 wasm 里跑；本机 loop 探针上快于 qemu | 需要静态构建、覆盖该二进制的全部指令/ABI；只能覆盖少量命令；动态/多线程/信号仍缺 | 作为**有界 PoC/教学**可以；不要外推成完整 Alpine |
| **动态翻译器（QEMU-in-wasm 等）** | 可跑未修改的 ELF，包括动态链接/自修改（取决于实现） | 体积大、启动/运行慢（本机 qemu 约 9× native）、仍需 wasm 侧文件系统/syscall 桥 | 如果目标是“跑现成二进制”，比 AOT 现实；但要接受性能和工程量 |
| **重编 Alpine 源码到 wasm32-linux（当前主线）** | 编译器/libc 处理 ABI、TLS、动态链接；语义完整度最高；可持续扩展 | 需要 wasm32 sysroot、libc/ABI 覆盖、构建系统改造；工作量大但路径清晰 | **推荐作为完整 Alpine 的主线**；与本 spike 的 AOT 不冲突 |
| **AOT 所有官方 .apk** | 不现实 | 指令覆盖率、动态链接、运行时、地址空间、优化器语义全部要解决 | 不建议作为近期目标 |

一句话：**AOT 适合“少量、静态、可枚举”的二进制；完整 Alpine 适合“重编源码 + 补 ABI”。**
两者可以并存：AOT 用于性能敏感的静态工具，解释器/动态翻译用于兜底。

---

## 6. 可复现资产

`tools/x86-aot-spike/`：

| 文件 | 说明 |
|---|---|
| `guest/hello_x86_64.c` | 无 libc 静态 hello，裸 `write`/`exit` |
| `guest/sumloop_x86_64.S` | 100M 次循环的运行探针；trip-count 与累加器在 `.data` |
| `lift_x86_64_to_llvm.py` | 有界 x86_64→LLVM IR lifter（capstone） |
| `run_wasm.mjs` | Node 宿主：write/exit/brk + guest 地址映射 |
| `bench.py` | native/qemu/wasm 计时与退出码校验 |
| `build_and_verify.sh` | 端到端构建、lift、运行、对照、计时、边界探针 |
| `retdec/` | RetDec v5.0 的 `.c`/`.ll`、syscall shim、wasm 构建/运行脚本 |

复现：

```sh
python3 -m pip install --user capstone
cd tools/x86-aot-spike
./build_and_verify.sh
PROBE_BIN=/path/to/busybox-static ./build_and_verify.sh
./retdec/build_and_run.sh
```

依赖：gcc、clang 19 + wasm-ld、Node ≥ 18、Python 3 + capstone；qemu 可选。
脚本不联网。`build/` 已被仓库的 `build/` 规则忽略。

许可证：仓库 Apache-2.0；`retdec/hello_nosys.retdec.{c,ll}` 与
`retdec/syscall_shim.ll` 是 RetDec v5.0（MIT）产物/适配文件，
保留其来源说明。

---

## 7. 实测限制（诚实清单）

- 只测了一个主机、一次会话；计时是中位数，不是严格基准。
- guest 只有 9–11 条指令，没有 libc、没有堆/栈帧、没有函数调用。
- 没有测动态链接、SSE/x87、TLS、信号、线程、`/proc`、`dlopen`、自修改。
- 没有构建 `llvm-mctoll`/Remill/rev.ng；它们的“可用性”只到资料核查级别。
- RetDec 的 `.ll` 是反编译管线的高层后端 IR（寄存器已折叠，
  `!insn.addr` 仍在），不是原始逐指令 lift，也不是 clang 重编译产物；
  它的 syscall 建模已实测有缺口（丢 `rax`）。
- wasm 计时为进程内；native/qemu 含进程启动。hello 行不是完全同口径，
  已在表中标注。
- 没有跑完整 Alpine，也不承诺。

---

## 附录 A：关键版本/来源

- RetDec v5.0: <https://github.com/avast/retdec/releases/tag/v5.0>；
  本机 `retdec-decompiler --version` = v5.0，commit `53e55b4b26e9b843787f0e06d867441e32b1604e`，build 2022-12-08；
  `llvm-mc (based on LLVM 8.0.0)`。
- llvm-mctoll: <https://github.com/microsoft/llvm-mctoll>；
  pin commit `8dfdcc7b7bf66834a761bd8de445840ef68e4d1a`（2022-11-17，LLVM 16 dev）。
- Remill: <https://github.com/lifting-bits/remill>；README 依赖表 LLVM 15+、
  XED v2025.06.08、glog v0.7.1、gtest v1.17.0、sleigh。
- rev.ng: <https://github.com/revng/revng>；GPLv2 整体。
- QEMU: qemu-x86_64 8.2.0（Debian/Deepin 打包）。
- LLVM: clang/wasm-ld 19.1.4；`--target=wasm32 -nostdlib`。

## 附录 B：本机抓到的关键错误/输出

```text
# RetDec 对 GCC 12.3 静态 hello
No matching plugins found for 'GCC 12.3.0'

# RetDec 对 busybox-static（240 s 超时）
timeout after: 240 seconds
-rw-rw-r-- 1 ... 35M busybox.ll
-rw-rw-r-- 1 ... 0    busybox.c

# 有界 lifter 对 busybox-static
lift_x86_64_to_llvm: ERROR: 0x4038e1: jmp target 0x4bede0 outside the decoded entry function

# 有界 lifter 的 PASS
PASS: static x86_64 -> LLVM IR -> wasm32 AOT spike (bounded instruction subset)
PASS: RetDec v5.0 IR -> wasm32 printed: hello from statically lifted x86_64
```
