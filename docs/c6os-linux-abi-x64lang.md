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
| `IMAGE_MAX` | 8 MiB | ≈8.75 MiB | 已确认 `guest image span too large`；已改为 16 MiB |
| `SYM_MAX` | 8192 | ≈18k 符号 | `more symbols than SYM_MAX` |
| `MAX_FUNCS` / module | 128 | 数千 | 需要动态函数表 |
| `LF_MAX_FUNCS_TOTAL` | 512 | 18k+ | 需要动态函数表 |
| `wasm/x64_runtime.c` syscalls | 10 | fs/socket/ioctl/signal/TLS 等 | 大量 `-ENOSYS` |
| 指令覆盖 | 整数子集 | glibc 可能含 SSE/向量 | 可能 hard error |

**结论**：只改 `IMAGE_MAX` 不够；x64lang 需要把函数/符号表从固定数组改成
动态容量，并扩展 syscall 桥。若指令覆盖出现硬错误，必须记录具体地址/字节，
不能跳过或伪造。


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
- **JSPI**：`WebAssembly.Suspending` 包装的 JS import 返回 Promise 时，wasm
  栈整体挂起；`WebAssembly.promising` 包装的导出返回 Promise。它适合软件
  MMU 缺页（VFS 读页）、阻塞 I/O、futex 等待。**JSPI 只挂起/恢复，不复制
  continuation**，所以不能直接克隆栈。
- fork/clone：软件 MMU 可复制页表并做 COW；但还要复制执行栈/寄存器上下文。
  “中断 wasm”本身不等于可克隆 continuation。可行路径是：
  1. checkpoint/replay：在明确的 syscall 边界保存内存+寄存器，子进程从
     checkpoint 重建；
  2. 或 x64lang 运行时自己保存/恢复栈快照。
  JSPI 可以辅助停在边界，但 clone 两份栈仍需上面的机制。这比 MMU 难，
  且必须逐点验证；不能假装任意 `fork()` 都透明。
- `mprotect`/文件映射因此不再是“宿主无法实现”，而是 **x64lang 软件 MMU
  的待实现能力**；c6os 宿主仍只看到规范 ABI。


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
