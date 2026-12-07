# c6os-linux-abi × x64lang 转换层设计

## 目标

c6os-linux-abi 的唯一基准是 **x86_64 Linux ABI**（号、参数顺序、64-bit
返回、结构布局）。普通 wasm32 C 的 ILP32 结构不是 ABI 结构。两者之间的
转换由 **x64lang** 负责，c6os 宿主不手写“猜结构布局”的隐式转换。

目标链路：

```text
x86_64 Linux ELF
      │  x64lang lift（保持 x64 号/参数/结构）
      ▼
wasm32 模块（guest 内存里仍是 x64 布局）
      │  x64lang runtime：x64_addr() 把 guest 地址翻成 wasm 偏移
      │  按 x64 号/参数/返回值调用 linux.syscall
      ▼
c6os 宿主：只实现 c6os-linux-abi
```

## 现状硬限制（必须解决，不能绕过）

x64lang 当前是“小二进制”设计，uya-agent 的静态 x64 二进制超出多项上限：

| 限制 | 当前值 | uya-agent 实际 | 后果 |
|---|---:|---:|---|
| `IMAGE_MAX` | 8 MiB | ≈8.75 MiB | 已确认 `guest image span too large`；已改为 16 MiB，S6b 之后是 256 MiB |
| `SYM_MAX` | 8192 | ≈18k 符号 | `more symbols than SYM_MAX` |
| `MAX_FUNCS` / module | 128 | 数千 | 需要动态函数表 |
| `LF_MAX_FUNCS_TOTAL` | 512 | 18k+ | 需要动态函数表 |
| `wasm/x64_runtime.c` syscalls | 10 | fs/socket/ioctl/signal/TLS 等 | 大量 `-ENOSYS` |
| 指令覆盖 | 整数子集 | glibc 可能含 SSE/向量 | 可能 hard error |

**结论**：只改 `IMAGE_MAX` 不够；x64lang 需要把函数/符号表从固定数组改成
动态容量，并扩展 syscall 桥。若指令覆盖出现硬错误，必须记录具体地址/字节，
不能跳过或伪造。




## 加壳、混淆与自修改代码

x64lang 是**静态二进制翻译器**：它在提升时读取 ELF 的代码字节并一次性
生成 IR。因此：

- **压缩壳（UPX 等）**：磁盘上的入口是解压 stub，真正的程序在运行时才被
  解压到内存。直接 lift 只会翻译 stub；stub 写代码页会触发 `@__x64_smc`
  保护（x64lang 不允许写已提升的指令字节），所以**不能直接跑加壳文件**。
  可行做法是先用 UPX `-d` 或原生沙箱脱壳，得到普通 ELF 后再 lift。
- **保护壳/VM 壳（VMProtect、Themida 等）**：原始代码不是普通 x86，而是
  壳自己的 VM 字节码；可见的 x86 只是 VM 解释器。x64lang 最多能翻译这个
  解释器（如果它用的指令都支持），**无法把被保护的原始代码恢复成 x86**；
  反调试/反虚拟机/时序检查也通常会让它拒绝运行。
- **自修改代码/JIT**：x64lang 目前对“写已提升代码字节”直接 trap，没有
  动态重翻译和 code-cache 失效机制。要支持就得加运行时 JIT/重提升，
  这是另一个量级的功能。
- **加密段**：提升时内容还是密文，无法静态解码；除非先脱壳。

结论：**加壳程序不是“编译不过”，而是静态翻译器看不到真正的代码**。
压缩壳可以先脱壳；VM 壳/强保护壳不在 x64lang 的能力范围内，除非实现
动态翻译和反反调试，这不值得作为 c6os-linux-abi 的前置目标。

## x64lang 的定位：user-mode DBT，不是全系统模拟器

x64lang 现在实际上已经是**用户态静态二进制翻译器（DBT）**：

- 它做指令语义翻译（x86-64 → LLVM IR → wasm/native），维护 guest 寄存器/
  栈/TLS、重定位、IFUNC、间接跳转 dispatcher、syscall 桥；
- 它**不是**解释器：没有逐条取指回退，未支持指令是提升期硬错误；
- 它**不是**全系统模拟器：没有 MMU/页表（软件 MMU 仍是设计）、没有内核、
  没有设备、没有完整信号/多进程语义；
- 它**不追求完整 x86-64**：x86-64 有 1000+ mnemonic、数千编码形式，
  x64lang 只做目标二进制实际到达的子集；未支持形式必须硬错误，不能假装。

这个定位很重要：继续把 x64lang 当“完整模拟器”会无限膨胀。优先级应是
**native wasm 路径**（源码直接编 wasm）为主，x64lang 只作为 x86-64 遗留
二进制的兼容层；兼容层的覆盖面由真实目标二进制驱动，而不是按 ISA 手册
逐条补齐。

## 软件 MMU / 线程 / fork 的可行性

x64lang 的提升代码**所有客户机访存**都经过 `@x64_addr(addr,width)`（见
`src/x64/lift.c6` 的 “guest memory accesses must go through @x64_addr” 测试），
因此软件 MMU 不是空想：

- 在 `@x64_addr` 内维护 per-process 页表：虚拟页 → 线性内存页/文件页；
  权限位、present、COW、guard page 都在这里判定；越权转成 Linux 的
  `EFAULT`/`SIGSEGV` 路径。
- 文件 `mmap`/`MAP_FIXED`：页表项指向 VFS 页，缺页时由运行时从 VFS 读入；
  `mprotect` 改 PTE；`munmap` 撤销映射。wasm 本身没有硬件页保护，但
  **所有访存都经过软件检查**，语义可兑现。
- pthread/futex：WebAssembly threads + shared memory + Atomics 提供真正的
  共享地址空间；`futex` 用 `Atomics.wait/notify`；每线程独立栈/TLS。
  需要 COOP/COEP、浏览器 feature gate 和 wasm 线程构建。
- **软件 MMU 本身不需要 JSPI**：页表翻译、权限检查、COW、上下文切换都在
  `@x64_addr` 内同步完成。只要页已驻留（预读/宿主同步读），缺页处理可以
  同步返回。
- **JSPI 只用于异步等待**：`WebAssembly.Suspending` 包装的 JS import 返回
  Promise 时，wasm 栈整体挂起；`WebAssembly.promising` 包装的导出返回
  Promise。它适合异步 VFS/网络读页、`Atomics.waitAsync` 式 futex 等待。
  **JSPI 只挂起/恢复，不复制 continuation**，所以不能直接克隆栈。
- **软件 MMU 可以把同一虚拟栈映射到不同物理页**：父/子 `rsp` 相同、物理页
  不同，页表 COW/独立 ASID 也可做；但 fork 还要复制 fd 表/信号/凭据/cwd 和
  **执行上下文**。x64lang 的 guest 寄存器在 `%x64.state`、guest 栈在内存，
  但 `call`/`ret` 目前映射到 wasm 调用栈；只复制 guest 栈和页表不能重建
  父进程的 wasm 帧。JSPI 只挂起/恢复，不复制 continuation。可行路径是 checkpoint/replay（在明确可重放的 syscall 边界
  保存内存+寄存器，子进程重建）或运行时保存/恢复栈快照。比 MMU 难，不能
  假装任意 `fork()` 透明。
- **clone(CLONE_VM) 线程**更可行：共享页表 + 每线程独立栈/TLS +
  WebAssembly threads/shared memory；仍需调度、futex 和浏览器 feature gate。
- `mprotect`/文件映射因此不再是“宿主无法实现”，而是 **x64lang 软件 MMU
  的待实现能力**；c6os 宿主仍只看到规范 ABI。




### wasm 执行上下文 vs guest 栈

“wasm 的上下文”不是只有 guest 栈。一个正在运行的 wasm 实例至少有：

- **操作数栈/值栈**：每条指令的临时值、局部变量；
- **调用栈/控制栈**：wasm 返回地址、frame 信息、异常处理状态；
- **每帧 locals**：LLVM 提升后的 SSA 值，可能从未写回 guest 内存；
- **PC**：当前 wasm 指令位置；
- **模块实例状态**：globals、table、memory（linear memory 才是 guest 能看到的）。

guest x86 栈只是 **linear memory 里的一段**，由 `rsp` 指向；x64lang 的
`%x64.state` 保存 16 个 guest 寄存器 + rip + flags，也在 linear memory 里。
但 lifted 代码的 `call`/`ret` 目前映射到 **wasm 调用栈**（`docs/semantics.md`
§5），所以 wasm 调用栈里还有父函数的 frame，**不在 guest 内存、也不在
`%x64.state`**。MMU 能把同一虚拟 `rsp` 映射到不同物理页，复制的是 guest
栈；它复制不了 wasm 引擎的调用栈。

因此 fork 有两种做法：

1. **把 wasm 栈在 syscall 边界压平**：所有 guest call/ret 走显式返回栈
   （返回地址/帧在 linear memory），每个 guest 基本块结束回到 dispatcher，
   wasm 栈上只剩 dispatcher 帧。此时“guest 内存 + `%x64.state` + 显式栈”
   就是完整可复制上下文，MMU 的 COW/独立物理页直接可用。
2. **不压平**：用 checkpoint/replay 或运行时保存/恢复 wasm 栈快照。

JSPI 能挂起/恢复一个 wasm 栈，但规范不提供复制 continuation；所以它不是
fork 的充分条件。

## 软件 MMU 的性能

当前 x64lang 的每次客户机访存已经要经过 `@x64_addr(addr,width)`（窗口检查 +
地址翻译），所以它已经是软件 MMU 的成本基线。再加页表/权限/COW 会更慢，
但可以分两层优化：

1. **快路径**：在提升代码里内联 TLB 查找（direct-mapped，8/16/64 项），
   命中时只做 `page_base + (addr & 0xfff)`；未命中才调用慢路径做页表遍历、
   权限检查、缺页处理。不要让每次访存都走完整页表。
2. **身份映射**：如果所有客户机窗口都落在 wasm32 可寻址范围内且布局固定，
   可以把 guest 地址直接当成 wasm 线性内存偏移；普通 load/store 不需要
   `x64_addr`，只有越界/保护/COW/文件页才进入 MMU 慢路径。x64lang 目前把
   stack 放在 `0x7fffff800000`，这是需要软件翻译的主因；把 stack 改到低地址
   （例如 rt 窗口之上）可以让 image/heap/mmap/stack 全部落进 4 GiB，但要
   重新核对 wasm 内存大小和各窗口不重叠。

预期（工程判断，不是实测数字）：无 TLB/每次完整页表遍历的版本在内存密集
负载上会明显慢；有内联 TLB+身份映射的快路径可以接近普通 lifted wasm 的
访存成本，慢路径只占少数。**最终必须用 benchmark 说话**，至少测：
memory 顺序读写、随机写、文件 mmap 缺页、pthread 切换、fork COW。


## 方案

### 1. x64lang 容量

- `SYM_MAX` 提到 65536 或改动态。
- `MAX_FUNCS` 与 `LF_MAX_FUNCS_TOTAL` 改成按输入增长（或至少 65536），
  并检查 wasm 内存预算：`MODULE_SLOT`/image/stack/heap/mmap 必须仍不重叠。
- 大 IR 的内存/时间要有上限和清晰报错；超过真内存就报告硬限制，不静默截断。
- **不改变** x64 ABI 语义；只改容量。

### 2. x64lang 运行时 syscall 桥

- `wasm/x64_runtime.c` 新增对 `linux.syscall(nr:i64,a1..a6:i64)->i64` 的导入。
- 对已实现的 10 个 syscall 保留现有运行时语义；其余 syscall 走规范桥：
  - `nr` 保持 x64 号；
  - 指针参数先用 `x64_check_range()` 校验，再用 `x64_addr()` 翻成 wasm 偏移；
  - **不转换结构布局**（guest 内存就是 x64 布局）；
  - 返回 x64 `>=0` / `-errno`。
- 哪些参数是指针必须按 syscall 逐个声明（不能把所有 i64 都当地址）：
  - `read/write` 的 buf；`openat` 的 path；`fstat/newfstatat/statx` 的
    out；`ioctl` 的 arg；`mount` 的字符串；`socket` 的 sockaddr；
    `sendmsg/recvmsg` 的 msghdr/iovec；等等。
- 未列入 c6os-linux-abi 的 syscall 返回 `-ENOSYS`，不伪造。

### 3. c6os 宿主

- `linux.syscall` 的 x64 模式：直接读 x64 布局结构；
  不做 wasm32 ILP32↔x64 转换。
- 内部实现可以复用现有 VFS/socket/进程模型；号表用 x64。
- 旧 asm-generic 路径只作为迁移后端，不是规范。

### 4. 测试门

1. `x64lang` 自测 `PASS: x64lang M4` 不回归。
2. 一个最小 static x64 hello（write/exit）经 x64lang 在 c6os 运行，输出字节
   与 native 一致。
3. `uya-agent --version` 经 x64lang 输出 `uya-agent 1.0.0`。
4. 再跑 TUI；TUI 需要 termios/ioctl/signal/TLS，全部走规范桥。

## 实施顺序

1. x64lang 容量（SYM/FUNCS）→ 能 lift 到 IR 或拿到第一条真正的 unsupported
   instruction。
2. 补指令覆盖（若需要）→ 能生成 wasm。
3. 扩 `linux.syscall` 桥 → 跑通 hello。
4. 跑 `uya-agent --version`。
5. 跑 TUI，补 fs/socket/ioctl/signal/TLS。
6. 最后才谈“所有旧 wasm32 guest 迁移”。

## 验收

- `x64lang` 对 uya-agent 的 lift 要么成功，要么报告具体的地址/字节/指令；
  不允许“跳过”。
- `uya-agent --version` 的 stdout 精确匹配。
- c6os 宿主不包含 wasm32 ILP32 struct 转换代码。
