# 原生 wasm 后端规格（direct backend），v1

本文是 `docs/x64lang-wasm-backend.md` 的可执行化规格：两个并行实现者（编码器 / 降级）
按本文的接口和判定表就能各自开工，不需要再互相协商。

> **实现状态（2026-12-07 实测，lifter `main` `51efc9f`）**：本规格已在 lifter 仓落地
> （`src/x64/wasm/{encode,lower,alu,blocks,flags,module}.c6`，纯 c6），`x64lang <exe>
> -o out.wasm` 默认直出，全程不经 `opt`/`clang`/`wasm-ld`/`wasm-opt`。但只到**单模块
> 自包含**：`run_direct()`（`src/main.c6`）按名拒绝 `--lib`、`--lib-path`、`--module`、
> `--rtld`、`--table-base`、`--program-module`（错误串写着 "… (D3)"）。因此 §2 的
> 直出/回退比例、§3.9 的共享表 + rtld、§3.10 里的模块元数据这几节当前**没有**对应
> 实现，读它们要按 `docs/x64lang-wasm-backend.md` §状态 的实测边界来读；其余各节
> （子集判定表、块划分、编码器 API）就是现在跑的那份实现。

**测量口径（所有数字可复现）**

| 项 | 值 |
|---|---|
| 被测 ELF | 冻结 guest `run-Et7xxG/guest.wasm` 对应的静态 busybox ELF；`.init+.text+.fini` = `0xdb13e` = **897,342 B**（`/tmp/wasm2/code.bin` 逐字节提取，base `0x401000`） |
| 指令来源 | **x64lang 自己的 `decode()`**（`/tmp/wasm2/dump.c6`），对 objdump 给出的 260,763 个指令地址逐条解码 → `/tmp/wasm2/dec.jsonl` |
| 解码成功 | 260,578 条 / 897,329 B；失败 185 条 / 818 B（SSE/AVX/x87，见 §1.5） |
| 函数表 | 提升器 `@x64_diag_fn_addr/_size`（`--lift-all`，`/tmp/wasm2/fns.json`）：3,808 个函数 |
| 提升指令数 | `--stats` 的 `instructions=318738`；本文按 `[addr,size)` 静态重算得 **318,735**（差 3 条 = 1e-5，作为口径自校验） |
| 函数重叠 | 各函数 `[addr,size)` 覆盖 1,111,951 B = 静态 897,329 B 的 **1.24x**（mid-function 入口），提升数 318,738 / 260,763 = **1.2223x** |
| 复现 | `node /tmp/wasm2/analyze.mjs` → `coverage.json` + 报表；`table_mnem.txt` / `table_forms.txt` 是本文 §1 的两张底表 |

代号：**D**=直出（v1 内联发射）、**H**=helper（同模块 outline 的 wasm 函数）、
**S**=stub（调用该指令的 IR 提升体）、**X**=hard（解码器都拒绝，整函数不可提升）。

---

## 1. 指令子集 v1

### 1.1 总量

| 类 | 指令数 | 字节 | 占静态字节 | 语义 |
|---|---:|---:|---:|---|
| D direct | 257,264 | 882,263 | **98.33 %** | v1 内联发射 |
| H helper | 307 | 731 | 0.08 % | 64 位 div/idiv/mul 107 + syscall 198 + cpuid 2 |
| S stub | 3,007 | 13,517 | 1.51 % | SSE 2,376 / x87 124 / 字符串 507（stos 290 + movs 217） |
| X hard | 185 | 818 | 0.09 % | 解码器拒绝，无提升体 → reason 4 |
| 合计 | 260,763 | 897,329 | 100 % | |

v1 用到的 **Mnem 只有 64 个**（枚举 95 个），按字节排序的完整表（`table_mnem.txt`）：

| mnem | n | B | % | forms | 类 | 备注 |
|---|---:|---:|---:|---:|---|---|
| MOV | 73,817 | 309,593 | 34.50 | 42 | D | 含 movabs/高字节/movnti 之外的 mov |
| CALL | 23,369 | 116,845 | 13.02 | 1 | D | 只有 rel32 |
| JCC | 28,649 | 77,686 | 8.66 | 2 | D | rel8 + rel32 |
| CMP | 15,405 | 60,694 | 6.76 | 40 | D | |
| LEA | 10,133 | 49,666 | 5.53 | 5 | D | 5 种形状 |
| JMP | 11,889 | 36,822 | 4.10 | 2 | D | rel8/rel32（间接见 §3.7） |
| TEST | 12,095 | 34,314 | 3.82 | 17 | D | |
| ADD | 5,638 | 22,471 | 2.50 | 26 | D | |
| XOR | 10,308 | 22,452 | 2.50 | 25 | D | 10,046 条是 32 位自异或（=清零） |
| POP | 16,222 | 21,135 | 2.36 | 1 | D | 只有 `pop r64` |
| AND | 3,439 | 15,392 | 1.72 | 35 | D | |
| SUB | 3,784 | 14,895 | 1.66 | 19 | D | |
| PUSH | 10,035 | 14,355 | 1.60 | 1 | D | `push r64` |
| PUSH_IMM | 6,364 | 12,836 | 1.43 | 1 | D | imm8 6,328 / imm32 36 |
| SSE | 2,376 | 12,194 | 1.36 | 23 | S | 28 个 SseOp，见 §1.5 |
| MOVZX | 2,454 | 10,826 | 1.21 | 8 | D | |
| XCHG | 5,713 | 9,839 | 1.10 | 4 | D | 3,403 条 reg-reg |
| INC | 2,915 | 8,389 | 0.93 | 13 | D | |
| MOVSXD | 2,134 | 8,074 | 0.90 | 4 | D | |
| OR | 1,975 | 7,731 | 0.86 | 37 | D | |
| RET | 3,460 | 3,460 | 0.39 | 1 | D | 无 `ret imm16` |
| SHL | 1,000 | 3,441 | 0.38 | 8 | D | |
| DEC | 1,119 | 2,979 | 0.33 | 9 | D | |
| SHR | 810 | 2,647 | 0.29 | 12 | D | |
| SETCC | 666 | 2,282 | 0.25 | 3 | D | **12 种 cc**（sete/setne/setae/seta/setbe/setb/sets/setl/setle/setg/setge/setns） |
| CMOVCC | 529 | 1,935 | 0.22 | 5 | D | **10 种 cc**（cmove/cmovne/cmovae/cmova/cmovbe/cmovb/cmovs/cmovns/cmovl/cmovg） |
| IMUL3 | 379 | 1,714 | 0.19 | 6 | D | |
| BT | 399 | 1,694 | 0.19 | 4 | D | |
| IMUL2 | 235 | 992 | 0.11 | 5 | D | |
| MOVSX | 190 | 963 | 0.11 | 15 | D | |
| JMP_IND | 121 | 742 | 0.08 | 2 | D | `jmp *r64` 22 / `jmp *m64,idx` 99 |
| DIV | 289 | 735 | 0.08 | 6 | H/D | 216 条 ≤32 位直出，**73 条 64 位走 H** |
| NEG | 303 | 657 | 0.07 | 3 | D | |
| CALL_IND | 203 | 614 | 0.07 | 4 | D | `*r64` 105 / `*m64` 81 / `*m64,idx` 13 / `*m64,rip` 4 |
| STOS | 290 | 583 | 0.06 | 1 | S | 全部 `rep stos` 族 |
| SAR | 179 | 536 | 0.06 | 8 | D | |
| CDQE | 258 | 516 | 0.06 | 1 | D | |
| MOVS | 217 | 434 | 0.05 | 1 | S | `rep movs` |
| CMPXCHG | 81 | 421 | 0.05 | 2 | D | 含 2 条 lock |
| SYSCALL | 198 | 396 | 0.04 | 1 | H | → `@__x64_syscall` |
| NOT | 160 | 366 | 0.04 | 3 | D | |
| NOP | 56 | 312 | 0.03 | 1 | D | 含 `66 90`/多字节 nop |
| X87 | 124 | 306 | 0.03 | 8 | S | 17 个 X87 op |
| IDIV | 110 | 283 | 0.03 | 4 | H/D | 81 条直出，**29 条 64 位走 H** |
| BSWAP | 116 | 264 | 0.03 | 2 | D | |
| ROL | 68 | 252 | 0.03 | 10 | D | |
| SBB | 63 | 182 | 0.02 | 8 | D | |
| PUSH_RM | 33 | 147 | 0.02 | 1 | D | |
| CDQ | 110 | 139 | 0.02 | 1 | D | cqo/cdq |
| ADC | 32 | 107 | 0.01 | 5 | D | |
| ROR | 17 | 57 | 0.01 | 3 | D | |
| MOVNTI | 8 | 39 | 0.00 | 1 | D | 普通 store（单线程内存模型） |
| SHRD | 4 | 19 | 0.00 | 2 | D | |
| MUL1 | 6 | 18 | 0.00 | 3 | H | 5 条 64 位 + 1 条 32 位（32 位也可直出，统一走 H 更省字节） |
| BTC | 3 | 15 | 0.00 | 1 | D | |
| BTR | 3 | 12 | 0.00 | 3 | D | |
| BSR | 3 | 9 | 0.00 | 1 | D | |
| BSF | 3 | 9 | 0.00 | 1 | D | |
| HLT | 6 | 6 | 0.00 | 1 | D | 发 reason 5 |
| CLD | 5 | 5 | 0.00 | 1 | D | 只清 DF 位 |
| SHLD | 1 | 5 | 0.00 | 1 | D | |
| LEAVE | 4 | 4 | 0.00 | 1 | D | |
| CPUID | 2 | 4 | 0.00 | 1 | H | 虚拟机型号，helper 查表 |
| CMC | 1 | 1 | 0.00 | 1 | D | |
| DECODE-ERR | 185 | 818 | 0.09 | 1 | X | §1.5 |

不在上表 = busybox 里根本没出现：`IMUL1`、`LODS`、`CMPS`、`SCAS`、`RET_IMM`、
`JRCXZ`、`XBEGIN/XABORT`、`RDSSP/INCSSP`、`MFENCE/LFENCE/SFENCE`、`BSWAP` 之外的
`LDMXCSR/STMXCSR`（本 ELF 0 条）、`arch_prctl` 相关（走 syscall）。

### 1.2 每条指令的降级判定表（v1 必须逐形状实现）

`coverage.json` 的 `forms[]` 是 468 行完整表（`n`/`bytes`/`bpi`/`class`/`imm{宽度:条数}`/形状）。
字节占比前 40 的形状（bpi = 该形状 x86 平均字节数）：

| n | B | % | bpi | imm(宽:条) | 形状 | 类 |
|---:|---:|---:|---:|---|---|---|
| 23,369 | 116,845 | 13.02 | 5.00 | — | `call rel32` | D |
| 11,808 | 59,657 | 6.65 | 5.05 | 4:11808 | `mov r32,imm` | D |
| 11,064 | 49,699 | 5.54 | 4.49 | — | `mov r64,m64` | D |
| 16,504 | 49,512 | 5.52 | 3.00 | — | `mov r64,r64` | D |
| 23,552 | 47,104 | 5.25 | 2.00 | — | `jcc rel8` | D |
| 6,861 | 35,359 | 3.94 | 5.15 | — | `lea r64,m64` | D |
| 5,097 | 30,582 | 3.41 | 6.00 | — | `jcc rel32` | D |
| 5,499 | 25,270 | 2.82 | 4.60 | — | `mov m64,r64` | D |
| 4,348 | 21,740 | 2.42 | 5.00 | — | `jmp rel32` | D |
| 10,046 | 21,462 | 2.39 | 2.14 | — | `xor r32,r32` | D |
| 5,597 | 21,314 | 2.37 | 3.81 | — | `mov r32,m32` | D |
| 16,222 | 21,135 | 2.36 | 1.30 | — | `pop r64` | D |
| 2,518 | 17,626 | 1.96 | 7.00 | — | `mov r64,m64/rip` | D |
| 6,549 | 15,923 | 1.77 | 2.43 | — | `mov r32,r32` | D |
| 7,541 | 15,082 | 1.68 | 2.00 | — | `jmp rel8` | D |
| 10,035 | 14,355 | 1.60 | 1.43 | — | `push r64` | D |
| 3,690 | 14,322 | 1.60 | 3.88 | — | `mov m32,r32` | D |
| 2,911 | 13,404 | 1.49 | 4.60 | 1:2317 4:594 | `add r64,imm` | D |
| 6,364 | 12,836 | 1.43 | 2.02 | 1:6328 4:36 | `push imm` | D |
| 4,211 | 12,633 | 1.41 | 3.00 | — | `test r64,r64` | D |
| 3,336 | 12,483 | 1.39 | 3.74 | 1:2558 4:778 | `cmp r32,imm` | D |
| 5,020 | 10,870 | 1.21 | 2.17 | — | `test r32,r32` | D |
| 1,752 | 8,669 | 0.97 | 4.95 | 1:1191 4:561 | `sub r64,imm` | D |
| 2,110 | 8,611 | 0.96 | 4.08 | 1:2110 | `cmp m8,imm` | D |
| 3,403 | 6,812 | 0.76 | 2.00 | — | `xchg r64,r64` | D |
| 1,494 | 6,420 | 0.72 | 4.30 | 1:1494 | `mov m8,imm` | D |
| 802 | 6,195 | 0.69 | 7.72 | 4:802 | `mov m32,imm` | D |
| 2,184 | 6,152 | 0.69 | 2.82 | 1:2184 | `cmp r8,imm` | D |
| 1,499 | 5,871 | 0.65 | 3.92 | 1:1052 4:447 | `and r32,imm` | D |
| 1,512 | 5,368 | 0.60 | 3.55 | — | `lea r32,m32` | D |
| 1,133 | 5,248 | 0.58 | 4.63 | 1:1071 4:62 | `cmp m32,imm` | D |
| 666 | 5,235 | 0.58 | 7.86 | 4:475 8:191 | `mov r64,imm`（含 movabs） | D |
| 1,583 | 4,749 | 0.53 | 3.00 | — | `inc r64` | D |
| 1,403 | 4,705 | 0.52 | 3.35 | — | `mov r8,m8` | D |
| 533 | 4,681 | 0.52 | 8.78 | 4:533 | `mov m64,imm` | D |
| 967 | 4,487 | 0.50 | 4.64 | — | `lea r64,m64/idx` | D |
| 963 | 4,439 | 0.49 | 4.61 | — | `movzx r32,m8` | D |
| 844 | 4,383 | 0.49 | 5.19 | 1:423 4:421 | `cmp r64,imm` | D |
| 1,423 | 4,269 | 0.48 | 3.00 | — | `movsxd r64,r32` | D |
| 775 | 4,227 | 0.47 | 5.45 | 1:757 4:18 | `cmp m64,imm` | D |
| 611 | 3,538 | 0.39 | 5.79 | 1:610 4:1 | `and m64,imm` | D |
| 3,460 | 3,460 | 0.39 | 1.00 | — | `ret` | D |

### 1.3 近失形状（near-miss）：必须显式判定的编码分歧

这些是"同一条 x86 语义、不同编码"的地方。降级器**按编码**而不是按助记符分派，
下表就是必须分开处理的分支（`imm` 列的"宽:条数"来自 §1.2 的实测计数）：

1. **ALU 立即数 imm8 vs imm32**：r32/r64 上 `83 /r ib`（符号扩展）**9,209 条** vs `81 /r iz` **2,989 条**；
   8 位形式 `80 /r ib` 共 14,020 条（恒 1 字节）；16 位 `66 81` 154 条。
   另有累加器形式 `04/05/0c/0d/.../3c/3d`（无 modrm）。判定：读前缀后的操作码字节
   `op`，`op<0x40 && (op&7)>=4` → 累加器形式，否则 `op&7` ∈{0..3,5} 走 modrm 形式。
   `or r64,imm` 的 206:8、`and r64,imm` 158:5、`xor r64,imm` 5:2 都是两种编码混用。
2. **MOV 立即数三种编码**：`B8+r io`（4:475，含 `48 b8+rd` movabs 8:191）、
   `C7 /0 id`（`mov r64,imm` 里 4 字节的那部分）、`C6/C7` 存储形式（`mov m64,imm` 533 条全是 imm32）。
   **movabs（imm64）191 条必须是 i64.const 全宽**，不能截断。
3. **16 位操作数前缀（0x66）**：2,193 条。`cmp r16,imm` 1:164 + 2:79、`and r16,imm` 1:6 + 2:47
   —— 16 位下立即数宽度是 imm8/imm16，且写回必须保留高 48 位（`i64.and 0xffff` 语义）。
   v1 必须支持 16 位（`wide16.c` fixture 覆盖）。
4. **移位三种计数编码**：`D0/D1`（隐含 1，无立即数字节）、`C0/C1 ib`、`D2/D3`（CL）。
   实测 `shr` 里有 810 条，其中 70 条是 D1 形式；v1 必须按 `op` 区分，并保留
   "计数 0 不动标志"（semantics §3.2）与 `0x3f/0x1f` 掩码。
5. **TEST 的累加器形式** `A8/A9` vs `F6/F7 /0`（`test r8,imm` 581:5）。
6. **IMUL3** `69 iz` vs `6b ib`（201:28 / 80:34）。
7. **PUSH 立即数** `6a ib` 6,328 vs `68 iz` 36；`PUSH_IMM` 的立即数在 `dst`（不是 `src`），
   降级器不要照抄 `src`。
8. **位测试** `0f ba /4..7 ib`（BT/BTS/BTR/BTC，imm8 恒 1 字节，含寄存器位串 >63 语义）。
9. **高字节寄存器** AH/CH/DH/BH（`dst.hi=1`）：写回必须 `i64.and 0xffff_ff00` 后 or
   `(v&0xff)<<8`，不能当普通 8 位寄存器；本 ELF 出现但频次极低，v1 允许直接 S 回退，
   若实现必须按此语义。
10. **`lock` 前缀 85 条**：单线程 wasm 语义下 `lock` 只需保证不撕裂（wasm 的 i64 load/store
    本身不撕裂），v1 按普通 RMW 发射，**不加 fence**（与 IR 链 `atomicrmw` 在单线程 wasm
    下的展开一致）；`fences.c` fixture 另有 MFENCE/LFENCE/SFENCE（本 ELF 0 条，fixture 有）。
11. **`rep` 前缀 510 条**：字符串指令整体 S 回退，见 §2。
12. **段前缀 425 条，全部 `seg=1`（FS）**：TLS（`%fs:0x28` canary、errno）。
    基址取 `%st` member 3（arch_prctl 设置），不是常数 0；`segpfx.c`/`fsgs.c` 覆盖。
13. **地址形式**：显式内存操作数 62,931 条（24.1 %），其中 RIP 相对 6,354、
    绝对（无基址/索引）**61**、带索引 4,749、仅基址 51,767、8 位位移为主。addr32（0x67）**0 条**，
    v1 可以不实现。
14. **`movzx/movsx/movsxd` 15 种宽度组合**（`movzx r32,m8` 963、`movsxd r64,r32` 1,423…），
    全宽 `i64.extend`/`i64.and` 组合。

### 1.4 helper（H）清单

| x86 | 次数 | helper | 说明 |
|---|---:|---|---|
| `syscall` | 198 | `@__x64_syscall(ptr %st, i64 nr, i64 a1..a6) -> i64` | 已有 runtime 实现（含 fork/execve/wait4 的 restart 语义），直出只发 call |
| 64 位 `div/idiv` | 73 / 29 | `@__x64_div128` / `@__x64_idiv128` | wasm 无 128 位；≤32 位形式（216/81）直出 |
| `mul/imul` 64 位单操作数 | 5 | `@__x64_mul128` | 同上 |
| `cpuid` | 2 | `@__x64_cpuid(ptr %st, i32 leaf)` | 虚拟型号，写 eax/ebx/ecx/edx |
| `rdtsc` | 0（fixture 有） | `@__x64_rdtsc` | 单调计数 |
| `ldmxcsr/stmxcsr` | 0（fixture 有） | `@__x64_mxcsr` | mxcsr 存 `%st` member 7 |

helper 一律**同模块 outline**（不是另一个模块），参数用 `(i32 st)` 传 `%st` 指针。

### 1.5 与真实解码器交叉校验

`decode()` 在 260,763 条上硬报错 185 条（818 B），全部落在提升器跳过的 10 个函数里：

| 编码 | 条数 | 对应 fixture |
|---|---:|---|
| `0f 38`（SSSE3/SSE4 map） | 108 | `sse.c` |
| `0f 3a`（SSE4.1/4.2 map） | 34 | `sse.c` |
| `0f c6`（SHUFPS/SHUFPD） | 22 | `sse.c` |
| `d9 /0,/2,/3`（x87 浮点 load/store） | 11 | `x87.c` `x87gap.c` |
| `f2 0f 5f`（DIVSD） | 6 | `sse.c` |
| `f2 0f 5d`（MINSD） | 4 | `sse.c` |

这 10 个函数（`bb.ll` 头部注释给出地址与触发编码）今天就是 reason-4 trap，
直出后端**不得**比现状更差，也不得"猜"：

```
0x401b38 SSE SHUFPS      0x401de0 SSSE3/SSE4 0f3a   0x41f37a SSE FP
0x42d2d5 SSE FP          0x42dc4b SSE FP           0x44d34b SSE FP
0x4d2cbf x87 FP          0x4d2f59 x87 FP           0x4d746f x87 FP
0x4d87c3 x87 FP
```

校验结论：`X` 集 = 解码器硬报错集（185 条，逐条对得上），没有第二类"静默跳过"。

---

## 2. 每函数分类与直出/回退比例

判定规则（三条，按顺序，缺一不可）：

```
X 计数 > 0                     → fallback   （整函数交 IR；但含 X 的函数 IR 也编不了 → 保持 reason 4）
S 指令数 * 2 >= 函数指令数     → fallback   （SSE/x87 为主，整函数交 IR 更省）
S 计数 > 0                     → mixed      （逐条 call stub）
否则                            → all-direct
```

| 类 | 函数数 | 占比 | 指令数 | 字节 | 说明 |
|---|---:|---:|---:|---:|---|
| all-direct | **3,266** | **85.77 %** | 209,347 | 709,975 | 整函数 100 % 直出 |
| mixed | 533 | 14.00 % | 108,494 | 398,245 | 其中 3,007 条是 stub，其余直出 |
| fallback | 9 | 0.24 % | 894 | 3,731 | 整函数交 IR（IR 链能编） |
| 合计 | 3,808 | 100 % | 318,735 | 1,111,951（1.24x 重叠） | |

按**指令**（而非函数）的投影，也就是直出后端实际要发射的条数：**315,017 D + 330 H +
3,388 S + 0 X = 318,735**，即 **98.9 % 的发射指令在 v1 子集内**，1.06 % 需要 stub 调用。
（X=0 是因为那 10 个函数没有提升体，根本不在 3,808 个函数里。这里 3,388 条 S 与上表
mixed 的 3,007 条差额 = 1.24x 的函数重叠复制，两者口径不同，都标了名字来源。）

### 2.1 阻塞源（每个非 all-direct 函数"卡在哪一条"）

| 阻塞族 | 函数数 | 字节 | 指令数 | 说明 |
|---|---:|---:|---:|---|
| SSE（任意） | 184 | 133,442 | 34,639 | 见下表细分 |
| `rep stos` | 161 | 103,194 | 29,181 | 字符串指令，整函数 S |
| `rep movs` | 113 | 82,024 | 22,303 | 同上 |
| movs+stos | 47 | 47,546 | 13,555 | |
| sse+stos | 19 | 20,027 | 5,281 | |
| movs+sse+stos | 6 | 7,439 | 2,154 | |
| movs+sse | 8 | 6,079 | 1,675 | |
| x87 | 1 | 1,654 | 432 | |
| sse+x87 | 3 | 571 | 168 | |

**SSE 细目（2,376 条，28 个 SseOp）**——这是"要不要把 SSE 挪进 v1"的唯一依据：

| SseOp | 条数 | 归类 |
|---|---:|---|
| `SS_MOVAPS_ST` | 313 | 纯搬移 |
| `SS_MOVSD_LD` | 255 | 纯搬移 |
| `SS_MOVAPS_LD` | 248 | 纯搬移 |
| `SS_MULSD` | 187 | 标量 double 算术 |
| `SS_SUBSD` | 158 | 标量 double 算术 |
| `SS_ADDSD` | 156 | 标量 double 算术 |
| `SS_XORPS` | 155 | 位运算（可 v128.const+ xor，或 2×i64） |
| `SS_MOVUPS_ST` | 149 | 纯搬移 |
| `SS_MOVSD_ST` | 146 | 纯搬移 |
| `SS_MOVUPS_LD` | 137 | 纯搬移 |
| `SS_CVTSI2SD` | 114 | 标量 double 算术 |
| `SS_MOVD_RM` | 55 | 纯搬移 |
| `SS_COMISD` | 53 | 比较→标志 |
| `SS_CVTTSD2SI` | 52 | 标量 double 算术 |
| `SS_MOVD_XMM` | 50 | 纯搬移 |
| `SS_DIVSD` | 46 | 标量 double 算术 |
| `SS_PADDD` | 32 | SIMD 整数 |
| `SS_PSLLD_IMM` | 24 | SIMD 移位 |
| `SS_UCOMISD` | 16 | 比较→标志 |
| `SS_PSHUFB/ANDPS/CVTSS2SD/PSRLD_IMM/MOVQ_XMM/CVTSI2SS/MULSS/CVTSD2SS/PCMPEQD` | 8/7/4/4/3/1/1/1/1 | 其余 |

→ **纯搬移 1,368 条（57 %）**，标量 double 算术+比较 789 条（33 %）。
**结论：v1 不做 SSE**；但 v1.1 只要补 `movaps/movups/movsd/movd/movdqa` 的 load/store
（用 v128 local + 一次 `v128.load/store`），就有 **123 个函数从 mixed 变 all-direct**
（76,201 B / 19,726 条指令），边际成本极低，建议作为 D2 之后的独立增量（不改 ABI）。

### 2.2 按体积的前 20 个非 all-direct 函数

（`stub` = S 指令数；"主要阻塞"= 该函数内 stub 指令的实测族与条数）

| addr | x86 B | insns | 类 | stub | 主要阻塞 |
|---|---:|---:|---|---:|---|
| 0x4c1401 | 8,122 | 1,861 | mixed | 2 | `movups`×2 |
| 0x40e8cd | 6,478 | 1,479 | mixed | 8 | `rep movs`×8 |
| 0x40e8f4 | 6,439 | 1,467 | mixed | 8 | `rep movs`×8 |
| 0x40e951 | 6,346 | 1,448 | mixed | 8 | `rep movs`×8 |
| 0x4c679b | 5,314 | 1,389 | mixed | 48 | `movaps`×48 |
| 0x40f03c | 4,575 | 1,027 | mixed | 8 | `rep movs`×8 |
| 0x4c4790 | 4,346 | 1,247 | mixed | 2 | `xorps`×1 + `movups`×1 |
| 0x413306 | 4,087 | 1,124 | mixed | 3 | `cvtsi2ss`/`mulss`/`cvtss2sd` 各 1 |
| 0x4021a9 | 3,742 | 1,148 | mixed | 16 | `movaps`×16 |
| 0x422941 | 3,716 | 1,015 | mixed | 1 | `rep stos`×1 |
| 0x49b008 | 3,646 | 906 | mixed | 88 | `movsd`×33 + `cvtsi2sd`×15 |
| 0x49b046 | 3,584 | 881 | mixed | 88 | `movsd`×33 + `cvtsi2sd`×15 |
| 0x4be092 | 3,544 | 910 | mixed | 5 | `movups`×2 + `movaps`×2 + `stos`×1 |
| 0x49b115 | 3,377 | 832 | mixed | 87 | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b167 | 3,295 | 812 | mixed | 87 | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b17d | 3,273 | 807 | mixed | 87 | `movsd`×32 + `cvtsi2sd`×15 |
| 0x45739b | 3,257 | 915 | mixed | 6 | `stos`×3 + `movs`×3 |
| 0x41497c | 3,191 | 787 | mixed | 1 | `rep stos`×1 |
| 0x4da564 | 3,158 | 802 | mixed | 317 | `movsd`×61 + `subsd`×59 |
| 0x44507e | 3,100 | 982 | mixed | 9 | `stos`×5 + `movs`×2 |

**注意**：体积最大的 20 个函数里 19 个的 stub 占比 < 10 % —— 即"大函数几乎全可直出"，
回退的成本集中在少数小函数上（这是本后端值得做的核心论据）。

### 2.3 按 stub 密度排的前 20（真正该整函数回退的）

| addr | insns | B | 类 | stub | 占比 | 阻塞（实测族×条数） |
|---|---:|---:|---|---:|---:|---|
| 0x4da564 | 802 | 3,158 | mixed | 317 | 40 % | `movsd`×61 + `subsd`×59 |
| 0x433c10 | 232 | 893 | **fallback** | 138 | 59 % | `xorps`×55 + `movaps`×41 |
| 0x4db288 | 427 | 1,624 | mixed | 110 | 26 % | `movsd`×40 + `xorps`×14 |
| 0x4dad45 | 178 | 755 | **fallback** | 94 | 53 % | `movsd`×30 + `subsd`×23 |
| 0x49b008 | 906 | 3,646 | mixed | 88 | 10 % | `movsd`×33 + `cvtsi2sd`×15 |
| 0x49b046 | 881 | 3,584 | mixed | 88 | 10 % | `movsd`×33 + `cvtsi2sd`×15 |
| 0x49b115 | 832 | 3,377 | mixed | 87 | 10 % | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b167 | 812 | 3,295 | mixed | 87 | 11 % | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b17d | 807 | 3,273 | mixed | 87 | 11 % | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b265 | 744 | 3,041 | mixed | 87 | 12 % | `movsd`×32 + `cvtsi2sd`×15 |
| 0x49b3e1 | 647 | 2,661 | mixed | 85 | 13 % | `movsd`×30 + `cvtsi2sd`×15 |
| 0x4da314 | 140 | 592 | **fallback** | 83 | 59 % | `mulsd`×25 + `subsd`×15 |
| 0x4da11f | 124 | 501 | **fallback** | 63 | 51 % | `subsd`×13 + `mulsd`×12 |
| 0x4db997 | 108 | 487 | **fallback** | 57 | 53 % | `mulsd`×15 + `addsd`×12 |
| 0x4c679b | 1,389 | 5,314 | mixed | 48 | 3 % | `movaps`×48 |
| 0x448629 | 268 | 954 | mixed | 32 | 12 % | `movaps`×14 + `movsd`×5 |
| 0x4db8e0 | 42 | 183 | **fallback** | 32 | 76 % | `mulsd`×12 + `subsd`×6 |
| 0x4db1ba | 44 | 206 | **fallback** | 31 | 70 % | `mulsd`×10 + `subsd`×7 |
| 0x44aae2 | 326 | 1,217 | mixed | 29 | 9 % | `cvtsi2sd`×10 + `stos`×5 |
| 0x492385 | 229 | 787 | mixed | 28 | 12 % | `movsd`×9 + `ucomisd`×7 |

9 个 fallback 函数（整函数交 IR）：`0x405134(12) 0x433c10(138) 0x4da11f(63) 0x4da314(83)
0x4dad45(94) 0x4db1ba(31) 0x4db8e0(32) 0x4db997(57) 0x4dbb7e(2)`（括号内为 stub 条数），
合计 894 条 / 3,731 B。它们只有 SSE，**IR 链能编**（所以叫 fallback 而不是 hard）。

### 2.4 直出/回退比例的验收口径

`--stats` 必须新增一行（D4），格式固定、可被脚本 grep：

```
backend=direct fns=3808 direct=3266 mixed=533 fallback=9 stub_insns=3388
               dispatch_blocks=70453 irreducible=235
```

---

## 3. wasm 表示

### 3.1 ABI 与函数签名（**headline 决定**）

直出函数签名必须与 HEAD `6b816fc` 的 IR 链一致，**不是**原型里的 `(i64×6)->i64`：

```wat
(func $x64_<addr>_sub_<addr> (param $st i32) (result) ...)
;; 即 void (ptr %st)：SysV 参数早已由调用方写进 %st，6 个寄存器不单独传
```

理由：共享 table 的 `call_indirect` 类型必须唯一；rtld/dispatch 已经按 `(i32)->void`
落地（`@__x64_call(i64 %target, ptr %st)` 内部 `call void %fp(ptr %st)`）。
原型用 `(i64×6)->i64` 只是为了量体积，**不可照抄**。

`%st` 布局（`%x64.state = type { [16 x i64], i64, i64, i64, i64, [16 x i128], [8 x i128],
i64, i64, i64, i64, i64 }`）：

| member | 内容 | 直出后端怎么用 |
|---:|---|---|
| 0 | `gpr[16]` | 进入时读、离开时写（§3.2） |
| 1 | `rip` | 只在对外的点同步（call 前、stub 前、trap 前） |
| 2 | `rflags` | lazy flags 物化结果写这里 |
| 3 / 4 | FS / GS base（arch_prctl 设置） | `seg=1` 的 425 条访存基址 |
| 5 / 6 | `xmm[16]` / `x87[8]`（i128） | v1 不碰（SSE/x87 走 stub） |
| 7 | mxcsr | helper 用 |
| 8,9,10 | x87 status / DF / 字符串计数等 | 字符串 S 前同步 |
| 11 | **本帧应返回的地址**（call 写入，**函数入口**校验；0=宿主帧跳过） | §3.5，**必须严格一致** |

### 3.2 GPR 与状态同步点

- 16 个 GPR、RIP、flags 一律是 wasm **locals**（i64/i32），同一个函数体内不落内存。
  **locals 映射（固定，两个实现者都照这个写）**：

  | local | 类型 | 内容 |
  |---:|---|---|
  | 0 | i32 | `st`（唯一的参数，`(i32)->()` 的 param） |
  | 1 | i32 | 访存地址/偏移临时 |
  | 2 | i32 | 标志/分派临时 |
  | 3..18 | i64 | 16 个 GPR：`rax,rcx,rdx,rbx,rsp,rbp,rsi,rdi,r8..r15`（**按 x86 编码序**，不是 SysV 序） |
  | 19 | i64 | lazy flags 操作数 a |
  | 20 | i64 | lazy flags 操作数 b |
  | 21 | i64 | lazy flags 状态字（§3.3：`kind/width/mat/CF/OF` 打包） |
  | 22 | i32 | 本次指令的 x86 地址（trap/call 用） |
  | 23 | i64 | 通用临时（每条指令复用，不跨指令保活） |

  共 24 个 locals，每个函数都一样（`w_begin_body` 里 RLE 压缩成 2–3 个 local 组），
  这样整个模块的 local 声明是常量形状，便于编码器与 `wasm-opt` 处理。
  x86 的 `rip` 不作为 local：全程是编译期已知的 `i64.const`（每个块入口一个常量）。
- 状态同步点（**只有这些**，其余一律不同步）：
  1. 函数**入口**：读 gpr[16] + member11（17 次 load），随后跑 §3.5 的帧校验；
  2. 函数**出口**（每条 `ret` 前）：写回 gpr[16]（16 次 store）；
  3. `call`/`jmp` 到**其他函数**前：写回 gpr[16]（被调方会重新读），rip = 目标；
  4. 调 **H helper** / **S stub** 前：写回 gpr[16] + rip + flags 物化；
  5. **trap** 前：写回 rip（reason 记录要地址）；
  6. 函数内**不**同步。
- 这个选择把 `%st` 流量从"每条指令"降到"每个调用边界"，是相对 IR 链（mem2reg 后仍占 ≤8 %）
  的主要收益之一。

### 3.3 lazy flags

`FLAGS = {kind, a, b, width, mat}` 落在 `fa`(19) / `fb`(20) / 状态字(21)，i32 临时用 local 2；
进入函数时全部置 `mat=0`（无有效标志），任何跨边界调用前必须物化。
物化点 = 26 类消费指令，实测 **29,939 条**（11.5 %）：`jcc` 28,649 + `setcc` 666 +
`cmovcc` 529 + `adc` 32 + `sbb` 63。公式取 `docs/semantics.md §3`（**唯一权威**）：

```
CF: sub  a<b ; add  r<a ; adc: t=a+b; r=t+CF; cf=(t<a)|(r<t) ; OF 用原始 b
ZF/SF/PF: 按目标宽度截断后再判
移位: 掩码 0x3f/0x1f，计数 0 时标志不变；shl/shr 的 CF = 最后移出位
mul/div: helper 返回后按 helper 写好的 %st.rflags 直接置 mat=1（不重建符号状态）
```

不物化的情形：`push`/`pop`/`mov`/`lea` 等不写标志的指令把状态字原样带过；
`cmc`（1 条）直接物化后翻转 CF。

**边界规则**：lazy 状态只能在函数内存在；任何跨函数/跨模块调用前必须物化并写
`%st.rflags`，否则 IR stub 读到过期 flags（`adc/sbb/jcc` 会算错）。

### 3.4 guest 栈、push/pop

`rsp` 是普通 local；`push`/`pop` 直接 `i64.store/load` 到 guest 内存（**不是** wasm 栈）。
实测：`push r64` 10,035 + `push imm` 6,364 + `push r/m` 33，`pop r64` 16,222，`leave` 4。
red zone 由 guest 自己维护（`rsp-128..rsp` 可写），直出后端不加限制。
`push`/`pop` 的访存走与 load/store 完全相同的软 MMU 路径（§3.8），不特殊化。

### 3.5 call / ret / 帧校验（**跨后端互操作的关键**）

协议与 `docs/semantics.md §5` 逐字一致，**校验发生在函数入口，不在 `ret`**：

- `call`（23,369 条 rel32 + 203 条 `*r/m`）：
  ```
  rsp -= 8
  store64(rsp, insn.addr + insn.len)      ; "下一条指令地址"，含全部前缀字节
  %st.rip     = target
  %st.member11 = insn.addr + insn.len     ; 本帧应返回的地址
  jmp/call target
  ```
- **函数符号入口**（每个直出体的第一条指令，等价于 IR 链的 prologue）：
  ```
  if (%st.member11 != 0) {
      if (rsp & 7)                  trap(entry_addr, 7)   ; 栈未 8 字节对齐
      if (load64(rsp) != member11)  trap(entry_addr, 8)   ; 返回地址不一致
  }
  ```
  `member11 == 0` 只有宿主直接进 `@_start` 这一帧（`[rsp]` 是 argc），跳过检查 ——
  **`0` 是"不校验"哨兵，不是 -1**。检查只在符号入口做，跳到函数中间的基本块不重跑。
  它不强制 `rsp % 16 == 8`（GCC 的 static callee 合法地在 0 或 8 mod 16 入栈）。
- `ret`（3,460 条）：`t = load64(rsp); rsp += 8;` 然后
  **回返回调用者**（wasm 的 `return`，因为 `call` 是 wasm call）。`ret` 本身不做校验。
- 尾调（`jmp`/`jmp *`）不压新返回地址，member11 保持外层调用者的值；
  跨函数尾调 = `@__x64_call` + `return`（与 IR 链的 tail 形状一致）。
- **不能**用 wasm 的 `return_call`（wasm32 tail-call 未普及）。
- `member11` 是 `%st` 的一次 store；每次 `call` 的 3 次访存（rsp、`[rsp]`、member11）
  与 IR 链相同，不是新增成本。

### 3.6 直接/间接分支与 br_table

- `jcc rel8/rel32` 28,649 条 → `br_if`（块内），块外 → `br` 到 dispatcher 的 label。
- `jmp rel8/rel32` 11,889 条 → `br`。
- `jmp *r64/m64` 121 条、`jmp *m64,idx` 99 条：
  **地址 → 块号** 用两级判定：
  1. 先减函数基址，`i32.ge_u nblocks` → 越界 → `@__x64_trap(target, 4)`
     （reason 4 = `unknown control-flow target`，与 IR 链同一编号同一路径）；
  2. `(target - fn_base) → 块号` 用**每函数升序 (addr, blockid) 对表 + 二分**：
     只在 178 个含间接跳转的函数里发，实测这些函数合计 **13,667 个块**，
     每项 6 B（u32 addr + u16 id）→ **≈82 KB** 常量池。
     （备选是 byte-granular u16 表：226,557 B × 2 = 453 KB，5.5 倍，v1 不用；
      若 D5 证明某个函数是热点再单独换。）
  3. 得到的块号进 `br_table`（项数 = 该函数块数，默认目标 = trap 块）。
     最大 327 项（间接跳转函数里），全局最大 467 项 —— 都在几百字节量级。
- `call_indirect` 只用于 stub/跨模块（§3.9）。
- 全局数字：70,453 个块（平均 18.5），其中 178 个函数含间接跳转（19 个含 >1 处）。
  块数分布：中位 7，p90 48，p99 160，最大 **467**（`0x4c1401`）。
  → 最大的 `br_table` 有 467 项（467×2 B ≈ 1 KB），可接受。

### 3.7 RIP 相对 / 绝对寻址与窗口表

- 有效地址 = `insn.addr + insn.len + disp`（RIP 相对 6,354 条），或 `disp`（绝对 61 条），
  或 `base + index<<scale + disp`（4,749 条带索引）。地址一律是 **i64**，wasm 里用 i32 偏移。
- 访存统一走两个已有函数（不要另造）：
  - 快路径：内联 `machine.c6` 的 FTLB 探针（L1 4096 组直接映射 + epoch 比较 + L2 64 项），
    命中时退化成裸 `i64.load/store`（字节序与 wasm 一致，小端）；
  - 慢路径：`call @x64_mmu_read(i64 addr, i64 width) -> i32` /
    `call @x64_mmu_write(i64 addr, i64 width) -> i32`，失败时由**它们**发诊断并 exit(134)。
- **窗口表**沿用 HEAD 的 `addr.c6` 数据驱动方案（不要写死 if 链）：
  `@x64_win_count/_base/_size/_ptr`，`LF_WIN_MAX=32`，接受规则
  `width>0 && width<=size && addr-base <= size-width`；迟到的模块用 `@x64_win_add()` 追加。
- FS 段（425 条）：`addr = %st.member3 + disp`（或 +base+index）。
- **错误串/退出码必须逐字节一致**（host 侧 reason 4 处理和测试都依赖它）：

| 场景 | 输出（stderr） | 退出码 |
|---|---|---|
| 越界/无窗口 | `x64lang: bad guest address <hex64> width <dec>\n` | 134 |
| 权限/mprotect | `x64lang: guest protection fault at <hex64> width <dec>\n` | 134 |
| 自修改代码写 | `x64lang: self-modifying code at <hex64>: write to <hex64> width <dec>\n` | **132** |
| 结构性 trap | `x64lang: guest trap at <hex64> reason <dec> (<reason text>)\n`（`@__x64_trap` 现有格式） | **132** |

### 3.8 软 MMU 与 trap 原因表

reason 编号是**冻结常量**（`trap_reason_text()` 已实现，直出不得改）：

| reason | 文本 | 直出触发点 |
|---:|---|---|
| 1 | `fell off the end of a lifted function` | 函数体末尾无终结指令/落入 dispatch 的 fallthrough |
| 2 | `divide error` | `div/idiv` 除零或商溢出 |
| 3 | `undefined instruction` | 遇到 X 类编码（理论上不可达，因为整函数回退） |
| 4 | `unknown control-flow target` | §3.6 越界；调用未提升地址（含 §1.5 的 10 个函数） |
| 5 | `privileged instruction` | `hlt`（6 条）、`cli/sti` 等 |
| 6 | `misaligned SSE memory operand` | SSE stub 内部（v1 不自己发） |
| 7 | `misaligned guest call stack` | 符号入口且 `member11 != 0` 时 `rsp` 非 8 对齐 |
| 8 | `guest return address mismatch` | 符号入口时 `[rsp] != member11` |

trap 记录：144 字节 `struct X64TrapRecord`（magic `"X64TRAP3"`），由 `@__x64_trap` 填，
`x64_last_trap()/_module()/_offset()` 三个导出读出 —— 直出调用同一函数即自动一致。

### 3.9 直出 ↔ 回退：共享表 + rtld

v1 采用**单模块**：runtime + 直出体 + IR stub 体全部链进同一个 wasm 模块，
`env.memory` 与 `env.__indirect_function_table` 各一份。理由：FTLB 的 epochs
（`@x64_ftlb_etag`/`@x64_ftlb_wetag`）是模块内 global，跨模块无法共享/失效广播；
D4 之后要做多模块（`--rtld`）必须先把这两个 global 导出或改成"跨模块不内联快路径"。

调用协议（复用 HEAD 已有设施，不新增 ABI）：

| 设施 | 签名/约定 | 用户 |
|---|---|---|
| `env.__indirect_function_table` | `funcref` 表，elem slot = `--table-base + row` | 所有模块共用 |
| `x64_slot_lookup(u64 addr) -> i64` | 二分查找，返回 slot 或 **-1** | 直出体查 stub/DSO 入口 |
| `@x64_dispatch_addr[k]` | 升序唯一 guest 地址（56,174 行） | `@__x64_call` 的块内二分 |
| `@__x64_call(i64 target, ptr %st)` | 二分 dispatch → `call_indirect` → 未命中 reason 4 | 所有间接调用/跨模块 |
| `x64_rtld_slot_addr/_slot/_count` | 导出，`LF_RTLD_SLOT_CAP=16384` | 动态模块注册 |
| `--table-base <n>` | 模块内 slot 的起点偏移 | 多模块共存 |

直出体对 stub 的调用形状（S 指令，3,388 处）：

```wat
;; 例：一条 rep stos 的替身
i32.const $st ; 同步 gpr/rip/flags 已在此前完成
call $x64_<addr>_sub_<addr>   ;; IR 提升体，签名 (i32)->()
```

若 stub 体在另一个模块 → 改为 `i32.const slot; i32.const $st; call_indirect (type (i32)->())`，
slot 由 `x64_slot_lookup` 在**加载时**解析一次并缓存进模块内常量池（不要每次 call 都查）。

syscall：`syscall`（198 条）→ `@__x64_syscall(ptr %st, i64 nr, i64 a1..a6) -> i64`，
参数从 local 取（rax,rdi,rsi,rdx,r10,r8,r9），返回写 rax；rcx/r11 的破坏语义由 runtime 处理。

宿主 import（默认 ABI 3，**十个**，一个不多）：

```
env.__x64_host_fd_write(i32 fd, i32 ptr, i32 len) -> i32
env.__x64_host_fd_read(i32 fd, i32 ptr, i32 len) -> i32
env.__x64_host_fd_close(i32 fd) -> i32
env.__x64_host_clock_gettime(i32 clk, i32 sec, i32 nsec) -> i32
env.__x64_host_getpid() -> i32
env.__x64_host_exit(i32 code) -> ()
env.__x64_host_argc() -> i32
env.__x64_host_envc() -> i32
env.__x64_host_arg(i32 index, i32 dst, i32 cap) -> i32
env.__x64_host_env(i32 index, i32 dst, i32 cap) -> i32
```

另有 `--linux-abi` 变体：**只** 一个 import
`linux.syscall(i64 nr, i64 a1..a6) -> i64`（x86-64 编号、-errno 返回、指针为线性内存偏移）。
直出后端不直接碰这两个 ABI —— 它们都在 runtime 里，直出只调 `@__x64_syscall`；
**但两种构建都必须能链接**（D3 验收里各跑一次）。

### 3.10 模块骨架（`w_finish_module` 产出的顺序）

```
type section      : 只声明用到的签名（(i32)->(), helper 的若干）
import section    : env.memory / env.__indirect_function_table / 十个 host import
func section      : 1 个 dispatcher + 3,808 直出体 + 178 个 stub 体 + rtld 胶水
table section     : 见 §3.9（--table-base 偏移）
memory section    : min=max=576 页（36 MiB），与 IR 链一致
global section    : rsp 镜像等（可选）
export section    : 与 IR 链逐字相同：memory, __stack_pointer, x64_program_abi, _start,
                    x64_mmu_*, x64_last_trap*, x64_mod_names
elem section      : 直出体 + stub 体 + rtld 行
code section      : 见上
data section      : 1,962,617 B 镜像 + 只读常量池（跳转表、i64 常量）
```

`x64_data` 的镜像按加载地址布局（`0x400000` 起、窗口 ≤16 MiB），窗口表与 IR 链同一张。

---

## 4. 块划分（结构化控制流）

### 4.1 leader 集

```
leader(函数) = { 函数入口 }
             ∪ { 每条 jcc/jmp/loop 指令的 rel 目标，若落在本函数 [addr,size) 内 }
             ∪ { 每条"条件转移/调用"的下一条指令 }
             ∪ { @x64_dispatch_addr 里属于本函数的行（间接跳转可达点） }
             ∪ { IR 侧已识别的 mid-function 入口 }
```

实测结果：3,808 个函数 → **70,453 块**（平均 18.5），循环 2,767 个。
中位 7 块、p90 48、p99 160、最大 467。**块划分必须复用 lift 的 leader 集合**
（`lift/discover.c6` 已有），不要另写一套，否则 mid-function 入口会和 IR stub 的边界错位。

### 4.2 嵌套规则（可归约 CFG）

1. 对块图求 SCC（Tarjan）。**每个 SCC 恰有一个外部前驱** → 可归约；
   该前驱块是循环头，循环体用一个 `loop` 包起来，回边 → `br $loop`。
2. 单前驱的条件分叉 → `if/else`，两臂各自向下；不收口的分叉（如 `if` 只有一臂）用
   `block` + 提前 `br` 表示。
3. 编译顺序 = 逆后序（RPO）的**反向**：先发射离函数出口最远的块，向前推到入口，
   这样每个块都可以用 `block` 包住"剩下的全部"，`br` 深度始终是 0/1（最省字节）。
4. `br` 到不在当前 label 栈上的块（可以回边到外层、不能前跳到未包裹的块）→ 该函数
   必须用 dispatcher 形状（§4.3），不允许"猜嵌套"。

### 4.3 例外与 dispatcher 回退

| 情形 | 判定 | 处理 |
|---|---|---|
| 不可归约（SCC 多入口） | **235 个函数**（276,425 B / 74,725 条，6.2 %） | dispatcher loop：`(block $ret (loop $L (block $b0..$bn) br_table …))`，每块尾部 `br $L` 并设 `pc`，`br_table` 用 pc 选块 |
| 跳进块中间（overlap） | 由 1.24x 重叠体现 | 新的 leader 切开原块（同一地址两份副本，成本已计入 1.2223x） |
| 函数内 `jmp` 到函数外 | 少见（PLT/tail） | 视作 `@__x64_call` + `return`（tail 形状） |
| `setjmp/longjmp` | `setjmp.c` fixture | v1：整函数 fallback（含 `rep`/复杂路径时已被 S 覆盖；`setjmp` 自身 1 个函数） |
| 异常/信号返回 | v1 不支持 | 整函数 fallback |

dispatcher 形状的字节代价：每块 +1 个 `block` 头（2 B）+ 一次 `pc` 赋值 + 一次 `br_table`
（块数×2 B），235 个函数合计约 74,725×0.3 ≈ 22 KB 额外头部，可接受。

### 4.4 需要量化上报的数字

- 可结构化发射：**3,573 个函数（93.8 %）**；dispatcher：235 个（6.2 %）。
- `br_table` 使用点：178 个函数（间接跳转），其中 19 个含多处 → 最多 19 张表。
- 每函数块数 → `br_table` 长度：中位 7 项，p99 160 项，最大 467 项。
- 这些数字在 `--stats` 里输出（§2.4 的 `dispatch_blocks=` / `irreducible=`）。

---

## 5. 编码器 API 契约（`src/x64/wasm/encode.c6`）

纯 c6，不依赖 clang/binaryen/wabt。两个实现者并行：A 写 `encode.c6`（本节），
B 写 `lower.c6`（§1–§4），接口以本节为准。

### 5.1 类型与全局约定

```
module x64.wasm;

struct Label {
    kind: u8;   /* 0=block 1=loop 2=if 3=else */
    arity: u64; /* 该 label 的入口栈高度（W_VERIFY 用） */
}

struct W {
    buf:  u8*;   /* 当前段缓冲（malloc 增长；W 只承载一个段） */
    len:  u64;
    cap:  u64;
    lab:  Label*;   /* 标签栈（malloc，cap_lab 增长；最大函数 467 块×2 层） */
    nl:   u64;
    cap_lab: u64;
    nlocal: u64;    /* 已声明的 local 总数（含参数） */
    nparam: u64;
    stack: u64*;    /* W_VERIFY 影子栈：每个 label 处的值栈高度 */
    nstack: u64;
    err:  i32;      /* 一旦置位，后续所有 w_* 调用都是 no-op */
}
```

**硬性约定**

1. 所有长度/索引写 **LEB128**；`u32` 用 `w_uleb`，`i32/i64` 用 `w_sleb`（`i64.const` 用 sleb）。
2. 段长度两遍写：先 `w_reserve_u32()` 占位（返回 offset），写完回填 `w_patch_u32(off, len)`。
   禁止"先算长度再写"（两次遍历会让常量池地址不稳）。
3. **任何函数失败一律 `err`**，不许静默跳过（设计文档硬约束）。
   `lower.c6` 必须保证"每条 x86 指令恰好落进 D/H/S/X 四类之一"。
4. 标签栈：`w_block/w_loop/w_if` push，`w_end` pop；`w_else` 只允许在栈顶是 `if` 时调用，
   调用后栈顶变 `else`。`w_br(depth)` 的 `depth` 必须 `< nl`，否则 `err`。
5. 每个函数体的最后一个字节必须是外层 `w_end`；`w_end_body()` 检查 `nl==0` 且 `err==0`。
6. 不可达指令（`unreachable`）之后到下一个 label 之前的字节可以任意（wasm 校验会跳过），
   编码器不负责消除，但 `lower.c6` 必须在每个终止指令后显式 `w_unreachable()`，
   否则验证器会因为栈高度不一致报错。

### 5.2 函数清单（全部必须实现，签名固定）

| API | 作用 | 备注 |
|---|---|---|
| `w_new(cap) -> W*` | 建缓冲区 | |
| `w_byte(w,b)` / `w_bytes(w,p,n)` | 原始字节 | |
| `w_uleb(w,v)` / `w_sleb(w,v)` / `w_f32(w,x)` / `w_f64(w,x)` | LEB / 浮点常量 | |
| `w_section_begin(w,id) -> u64` | 记长度占位 | 返回回填偏移 |
| `w_section_end(w,off)` | 回填长度 | |
| `w_begin_module(w)` | 写 magic+version | |
| `w_add_type(w, nparam, params: u8*, nres, res: u8*) -> u32` | 去重后返回 typeidx | 只允许 `(i32)->()`、`(i64..)->i64` 等少数 |
| `w_add_import_func(w, mod:str, name:str, typeidx)` | import | |
| `w_add_import_mem(w, mod:str, name:str, min,max)` | import | `env.memory` |
| `w_add_import_table(w, mod:str, name:str, min,max)` | import | `env.__indirect_function_table` |
| `w_add_func(w, typeidx) -> u32` | funcidx | |
| `w_add_export(w, name:str, kind:u8, idx)` | export | |
| `w_add_elem(w, offset:u32, funcs:u32*, n)` | elem 段 | slot = table_base + i |
| `w_add_data(w, offset:u32, p:u8*, n)` | data 段 | 镜像 + 常量池 |
| **`w_begin_body(w, funcidx, nparam, nlocal, localtypes:u8*)`** | 开函数体 | 写 local 声明（RLE 压缩），置 `nlocal=nparam+nlocal` |
| `w_end_body(w)` | 结束函数体 | 校验 `nl==0` |
| **`w_local_get(w,i)` / `w_local_set(w,i)` / `w_local_tee(w,i)`** | 局部变量 | `i` 必须 `< nlocal`，否则 `err` |
| `w_i32_const(w,v)` / `w_i64_const(w,v)` | 常量 | i64 用 sleb |
| `w_i32_load/store(w,off)` / `w_i64_load/store(w,off)` | 访存 | 对齐 1（guest 允许非对齐） |
| **`w_i64_load8_u/8_s/16_u/16_s/32_u/32_s(w,off)`** | 窄访存 | `movzx/movsx` 与 8/16 位读；`32_u/32_s` 用于 `mov r32,m32` |
| **`w_i64_store8/16/32(w,off)`** | 窄写 | 写回 8/16/32 位操作数（高字节清零由 lower 负责） |
| `w_i32_add/sub/mul/and/or/xor/shl/shr_u/shr_s(w)` | ALU 一套 | i32 |
| `w_i64_add/sub/mul/and/or/xor/shl/shr_u/shr_s(w)` | ALU 一套 | i64 |
| **`w_i64_clz/ctz/popcnt(w)`** | 位扫描 | `bsf/bsr/tzcnt` 的基础 |
| **`w_i64_rotl/rotr(w)`** | 循环移位 | wasm 无此指令，编码器内部展开成 `(x<<n) 或 (x>>(64-n))`（按位或），并对 `n=0` 特判 |
| `w_i64_div_s/div_u/rem_s/rem_u(w)` | 乘除 | 32 位形式也走 i64（避免 wasm i32 除法陷阱） |
| **`w_i64_extend8_s/16_s/32_s(w)`** / **`w_i32_extend8_s/16_s(w)`** | 符号扩展 | `movsx/movsxd/cdq/cqo` |
| `w_i32_extend_i64_u/s` / `w_i64_extend_i32_u/s` / `w_i32_wrap_i64` / `w_i64_eqz` | 宽度转换 | |
| `w_i32_eq/ne/lt_u/lt_s/gt_u/gt_s/le/ge`（i64 同套） | 比较 | |
| `w_i32_eqz` / `w_i64_eqz` | | |
| **`w_block(w, bt)` / `w_loop(w, bt)` / `w_if(w, bt)` / `w_else(w)` / `w_end(w)`** | 结构化 | `bt`：0=void(`0x40`)、1=i32(`0x7f`)、2=i64(`0x7e`)；**不支持多值块**（v1 用不到，多值会逼出 typeidx） |
| **`w_br(w, depth)` / `w_br_if(w, depth)` / `w_br_table(w, n, depths:u32*, dflt:u32)`** | 分支 | `w_br_table` 内部校验 `depths[]` 全部 `< nl`，默认目标同样校验 |
| `w_return(w)` / `w_unreachable(w)` | | |
| **`w_call(w, funcidx)`** | 直接调用 | |
| `w_call_indirect(w, typeidx, tableidx)` | 间接调用 | 用于 stub/DSO |
| `w_select(w)` / `w_drop(w)` | | |
| `w_nop(w)` | | 用于对齐/调试 |
| **`w_finish_module(w, path:str) -> i64`** | 写文件 | 返回字节数，失败 `err` |
| `w_stats(w) -> WStats` | 计数 | 供 `--stats backend=direct` |

### 5.3 校验责任划分（避免两个 worker 互相等）

- **编码器负责**：LEB 正确、段顺序/长度回填、标签栈平衡、local 索引边界、
  `br` 深度边界、`w_br_table` 的项数与默认目标、函数体结尾。
- **降级器负责**：wasm 栈类型正确、每条路径的栈高度一致（终止指令后立刻 `unreachable`）、
  块结构与 §4 的 leader 集一致。
- 类型错误由 `wasm-validate`（binaryen 120 自带）在测试里兜住 —— **不要求**编码器做类型推导。
  但编码器必须提供 `W_VERIFY` 编译开关，打开时维护 `stack[]` 影子栈只检查
  "块结束处栈高度 == 块入口高度" 这一条（成本低、能抓住 90 % 的降级 bug）。

---

## 6. 测试计划

### 6.1 分层

| 层 | 内容 | 命令 |
|---|---|---|
| L0 单元 | 编码器对拍：固定 API 序列 → 与 `wasm-as` 编出的字节逐字节比较（10 个用例：LEB、if/else、br_table、local RLE、段回填） | `node tests/bench/emit_parity.mjs`（新增） |
| L1 结构 | 直出模块必须 `WebAssembly.validate` 通过；导出集合与 IR 模块**相同**（逐名比较） | `node -e "WebAssembly.validate(...)"` + 导出 diff |
| L2 差分 | 95 个 fixture（77 顶层 + m2/m3/m4 共 18）双后端跑，比较 `(stdout, exit code, stderr)` 三件套，trap 用例还要比 144 B trap 记录 | `tests/run.sh --backend=direct`（新增开关） |
| L3 真 guest | busybox 9 个命令 + 体积/速度基准 | §6.3 |
| L4 回归 | 默认后端产物 hash 不变 | `tests/m3_hash.sh` + `tests/expected/default-artifacts.sha256` |

### 6.2 fixture → 特性映射（L2 必须全绿，每个都点名；全部为 `tests/fixtures/` 现有文件）

| fixture | 覆盖的规格条款 |
|---|---|
| `hello.c` `sumloop.c` `aluops.c` `alu_rmr.c` `accimm.c` `adcimm.c` | §1.2 主表、§1.3(1)(2) 立即数编码、§3.2/3.3 |
| `wide16.c` `cdqo.c` `dblshift.c` `bitops.c` `bitscan.c` `tzcnt.c` | §1.3(3)(4)(8)、16 位语义、shld/shrd、bsf/bsr |
| `jcc.c` `backedge.c` `midjcc.c` `midjump.c` `jumptable.c` `reachable.c` | §4.1 leader 集、§4.2 嵌套、§3.6 br_table |
| `jumptable_bad.c` `midjump_bad.c` `midjcc_bad.c` `nullcall_live.c` `badop.c` `ud2.c` `hlt.c` `divzero.c` | §3.6/3.8 reason 1/2/3/4 的**字面**一致 |
| `callstack.c` `callseed.c` `poprm.c` `midind.c` | §3.5 member11 协议、reason 7/8 |
| `badaddr.c` `mprotect_sw.c` `mprotect.c` `mmu_sw.c` `win_table.sh` | §3.7 窗口表、错误串、exit 134 |
| `segpfx.c` `fsgs.c` | §1.3(12) FS 段 |
| `sse.c` `ssealign.c` `xorpd.c` `x87.c` `x87gap.c` `x87lock.c` `mxcsr.c` `movmsk.c` `cvtround.c` `i128.c` | §2 stub/fallback 路径（reason 6 只允许由 stub 发出） |
| `atomics.c` `fences.c` `lockskip.c` `movnti.c` | §1.3(10)(11) lock/rep 语义 |
| `cpuid.c` `rdtsc.c` `rdtsclink.c` `xbegin.c` `setjmp.c` `incssp.c` `rdssp.c` | §1.4 helper |
| `funcptr.c` `vtable.c` `ifunc.c` `ifunc_ptr.c` `multi.c` | §3.9 共享表/rtld/多模块 |
| `init_array.c` `fini_*.c` `startref.c` `nullcall_dead.c` `callseed_cap.c` | 入口/出口、reason 1 |
| `net_echo.c` | 完整 syscall 往返 |

### 6.3 busybox 真 guest（L3）

| 用例 | 通过判据 |
|---|---|
| `busybox echo hello` | stdout 逐字节等于 IR 后端与原生 |
| `busybox sha256sum /tmp/1MiB` | 输出 hash 相同；**耗时 ≤ IR 后端**（目标 1.5x 加速） |
| `busybox --list` | 输出相同（大量 `rep movs`/SSE 路径，压 stub） |
| `busybox sh -c 'for i in $(seq 1000); do : ; done'` | 输出/退出码相同（压 dispatcher 与 call/ret） |
| `busybox ls -la /` | 输出相同（目录遍历 + mmap） |
| 体积 | 镜像 ≤ 12 MB（D5 硬指标），目标 ≤ 8 MB（见 `estimate.md`） |
| `--stats` | `backend=direct` 行存在且数字与 `coverage.json` 一致（±0，因为同一算法） |

### 6.4 里程碑验收（与设计文档一致，判据可脚本化）

- **D1** 编码器 + 垂直切片：`hello.c` 直出可运行；`WebAssembly.validate` 通过；
  stdout/exit 与 IR 相同；`tests/insns.sh` 全绿。
- **D2** `hello/sumloop/args/aluops` 直出且三件套逐字节一致；L0 对拍 10/10；
  `W_VERIFY` 影子栈在 95 个 fixture 上 0 报错。
- **D3** 每函数分类上报（§2.4）+ stub 比例 ≤ 2 %（实测 1.06 %）；
  busybox 三命令跑通；`--linux-abi` 构建也能跑通 `hello`。
- **D4** `--backend=ir|direct|hybrid`（默认 `ir`）；默认产物 hash 不变（`m3_hash.sh`）；
  hybrid 模式下 `direct` 与 `ir` 混链，`x64_slot_lookup` 命中率 100 %（stub 全部解析）。
- **D5** 体积/速度收尾：≤12 MB、sha256sum ≥1.0x；窗口免翻译（`@x64_win_*` 常量折叠）
  与 outline MMU 的收益单独出报告，不回退 D3/D4 的判据。

### 6.5 不许出现的失败模式（每条都有自动检查）

1. 静默跳过一条指令 → `--stats` 的 `direct+mixed+fallback.fns == 3808` 且
   `D+H+S+X == 318,738`（差 ≤3 的统计口径误差），否则 CI 红。
2. trap 文本/编号漂移 → L2 的 trap 用例逐字节比对 stderr。
3. 默认后端产物变化 → `tests/expected/default-artifacts.sha256`。
4. stub 未解析就运行 → hybrid 加载期断言 `x64_slot_lookup != -1`，失败即走
   `@__x64_trap(target, 4)`（退出 132），并打印地址。