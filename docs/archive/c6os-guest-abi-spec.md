> **已归档（2026-12-07）**：本文件描述的是c6os Guest Linux ABI 规范讨论稿（未实现），现行文档是 [docs/c6os-linux-abi.md](../c6os-linux-abi.md)。

# c6os Guest Linux ABI 规范（c6os-guest ABI v0，讨论稿）

> 状态：**规范草案，未实现**。本文只定义契约，不改内核、不加代码。
> 关联：[linux-abi-portable.md](linux-abi-portable.md)（带 MMU 的 full personality 分层）、
> [wasm-linux-generic-design.md](../wasm-linux-generic-design.md)（wasm 实例）、
> [linux-abi.md](../linux-abi.md)（x86-64 ELF 实例）、[wasm-linux-abi-coverage.md](../wasm-linux-abi-coverage.md)（覆盖表）。

## 0. 这份规范解决什么

把现有两条路线抽象成**同一套可复制的契约**：

| 现有实例 | 可执行文件 | 陷入/调用方式 | 真正提供 OS 语义的地方 |
|---|---|---|---|
| `port/x86_64` + `LINUX_ABI=1` | x86-64 ELF / ld.so | `syscall` / `int 0x80`，ring0↔ring3 | c6os 内核（有 MMU/特权级） |
| `port/wasm` + `abi/wasm-linux` | wasm module | guest import → 宿主 shim → `lx_syscall_wasm` | 宿主引擎 + JS shim（`c6_wasm_*`） |
| **本规范的目标**（S3 / rv32 / 未来 MCU） | `.c6g` 模块（第 4 节） | guest import `c6os_syscall` → 固件内 shim | c6os port + 驱动 |

**核心判断**：MMU 不是 Linux ABI 的必要条件，*可控制的二进制格式 + 一条收窄的 syscall 边界 + 软件指针检查* 就够。
wasm 先例证明的是**方法**，不是"把 wasm 产物直接搬到 MCU"：wasm 之所以轻，是因为 fs/socket/spawn/console 全由宿主引擎兜底；
MCU 上这些必须自己提供，所以本规范的第一等公民是**宿主能力契约**（第 5 节），而不是 syscall 号表。

目标体验：用户写 POSIX C → 用对应平台的 c6os 交叉工具链编译、打包成 `.c6g` → 传到板上 →
shell 里 `run /apps/hello` → guest 动态加载、建任务、执行、退出。换架构时**只换四张表 + 一组 port 钩子**。

---

## 1. 两个 profile，一套语义

| profile | 适用 | 可执行文件 | 内存 | 是否在本规范范围 |
|---|---|---|---|---|
| `linux-full` | x86_64 / 有 MMU+USER | ELF64 + ld.so | 每进程页表、COW、mprotect | 否（见 [linux-abi-portable.md](linux-abi-portable.md)） |
| **`c6os-guest`** | wasm32 / Xtensa / rv32 / 其它 MCU | `.c6g`（wasm 用 module 适配） | 单地址空间 + 软件边界 | **是** |

> **现状说明**：`lx/` 目前只是 [linux-abi-portable.md](linux-abi-portable.md) 的规划分层（A1 起施工），
> 仓库里还没有 `lx/` 目录；语义代码仍在 `linux/`，且含 `rax`/`rip` 等 x86 字样。
> 本文凡说"复用 `lx/` 语义核心"，指的是**按该设计分拆后复用同一批语义代码**，不是现在就能直接 include。

两个 profile **共享**的是：syscall 名字与语义、`-errno` 约定、中性结构体语义、`lx/` 语义核心的任务/fd/VFS/等待队列实现。
**不共享**的是：寄存器帧、ELF/auxv/信号帧、页表、地址空间布局。
因此 `linux-full` 的 `lx_abi` 表（含 `elf_machine`/`mmap_base`/`sigframe` 构造器）**不可直接套到 guest profile**；
guest profile 需要的是更小的 `c6os_guest_abi` 表（第 3 节）。

---

## 2. 分层与三条硬规则

```
guest 程序（POSIX C，交叉编译）
        │  .c6g：import 表 + 段 + 重定位        ← 工具链契约（§6）
        ▼
port 内 loader：分配 guest 内存 → 装段 → 解析 import → 刷 I-cache → 建任务 → 跳入口
        │
        ▼
abi/<guest-abi>/   ：号表翻译 + 结构布局打包/解包 + 指针校验   ← 字节级契约（§3）
        │
        ▼
lx/ 语义核心        ：fd 表、VFS 桥、时钟、等待队列、spawn 策略 ← 规划分层，由现有 linux/ 语义代码分拆而来
        │  host_ops（§5）
        ▼
port/<arch>+<soc>   ：内存、tick、console、FS、NET、cache 一致性
```

1. **`lx/` 里没有寄存器名、架构指令、ELF 头、绝对地址常量。**
2. **`abi/` 里没有策略**：只做"取参数/写返回值/按布局编解码结构/校验指针"。
3. **`port/` 里没有 syscall 号和 Linux 结构体**：port 只实现 `host_ops`，不知道 guest 跑的是 Linux ABI。

CI 门禁建议沿用 [linux-abi-portable.md](linux-abi-portable.md) §1 / A5 规划的 `check-layering` grep 禁词思路
（当前 Makefile 尚无该 target，这是规范建议而非现状），扩展到 `.c6g` loader。

---

## 3. 冻结契约一：syscall 边界

### 3.1 唯一入口

guest 只导入**一个**符号（其余都是 host 可选能力，见 §5）：

```
i64 c6os_syscall(i32 nr, i32 a1, i32 a2, i32 a3, i32 a4, i32 a5, i32 a6);
```

- 32-bit profile：所有参数与指针都是 guest 空间 32-bit 值；返回值是 `i64`（时间/偏移用 64 位），错误用 **`-errno`**。
- 64-bit profile：参数与返回值统一 64-bit；作为 v1 之后的独立 profile，不与 32-bit 混用。
- guest 指针是 **guest 空间地址**，由 loader 在第 4 节的重定位里确定；host 每次解引用前必须过 §3.4 的校验。

> 为什么不直接复用 wasm 的 `env.uya_wasm_syscall`：它的号表是 x86-64 号 + 既有布局，属于历史包袱；
> 本规范把"号/布局"收敛成一张可审计的表，wasm 侧用 adapter 保留旧入口不变（回归要求）。

### 3.2 号表：asm-generic 子集，冻结

以 `tools/wasm-abi/vendor/musl/arch/wasm32/bits/syscall.h.in`（pin
`637b0d25…`，sha256 `295ad2317…`，见 [wasm-abi/README.md](../../tools/wasm-abi/README.md)）为**唯一权威来源**：
`read=63`、`write=64`、`openat=56`、`close=57`、`exit=93`、`clock_gettime=113`（32-bit 的 `clock_gettime64`=403 由翻译层按 time64 规则处理）、`socket=198`、`connect=203`……（逐项见 [wasm-linux-abi-coverage.md](../wasm-linux-abi-coverage.md) 的 `asm-generic nr` 列）

规则：

- c6os 的 `WASM_LX_SYS_*` **多数沿用 x86-64 号**（`read=0`/`write=1`/`exit=60`/`openat=257`/`socket=41`），
  但 `sendto=46` vs x86-64 `44`、`recvfrom=47` vs `45` 已漂移（见 coverage 表）。标准表以 asm-generic 为准，
  `abi/<guest-abi>/` 必须显式翻译，不能直接把 `WASM_LX_SYS_*` 当 Linux 号用。
- 每个 `abi/` 只实现**冻结子集**；未实现的号一律 `-ENOSYS`，由 libc 回退（例如 `statx→ENOSYS` 触发 musl 的 `fstatat` 路径）。
- c6os 扩展能力（module、yield、host 特定）不开新号，走 §5 的**具名 import**。

### 3.3 结构体布局：固定、显式、可生成

每个 profile 固定一张布局表（大小、字段偏移、字节序），由工具生成文档，禁止手写漂移：
`timespec`（两个 i64，16B）、`timeval`、`pollfd`（8B）、`sockaddr`（16B）、`stat`（明确选用哪一套，
不得混用 x86-64 144B 与 asm-generic 128B）、`termios`（60B）、`winsize`（8B）、`iovec`。
参考 `abi/wasm-linux/wasm_abi.h:48-231` 与生成脚本 `tools/wasm-abi/coverage.mjs`（`--check` 模式进 CI）。

### 3.4 指针校验（替代 MMU）

host 边界对每个 guest 指针执行 `range_ok(ptr, len)`：`ptr + len` 不溢出、整段落在当前任务的 guest 区域内，
否则 `-EFAULT`。这是无 MMU profile 的**安全底线**，不是优化项；对应现有 `wasm_syscall.c6:87-98` 的实现。
必须承认残余风险：guest 的非法写仍可能破坏自身任务数据；guest 崩溃可能带走整个系统，
所以该 profile 的定位是**嵌入式任务隔离**，不是 VPS 级多租户隔离。

### 3.5 冻结契约表

`c6os_guest_abi` 至少包含：`id`、`name`、`profile`（32/64）、号表指针与长度、结构体布局描述、
`nr/arg/set_ret` 访问器（或等价的直接调用约定）、`translate_nr()`、`pack_*/unpack_*()`、`range_ok()`。
换架构 = 新写一份 `abi/<guest-abi>/`；语义实现不动。

---

## 4. 冻结契约二：guest 二进制格式 `.c6g`

目标：**自描述、可重定位、不依赖 ELF/MMU**，且能由交叉工具链的链接结果机械转换。

```
"C6G1" | version:u16 | flags:u16 | arch_id:u32 | abi_id:u32
       | entry:u32 | mem_hint:u32 | stack_size:u32
       | seg_off:u32, seg_n:u16 | rel_off:u32, rel_n:u16
       | imp_off:u32, imp_n:u16 | exp_off:u32, exp_n:u16
segment : { vaddr:u32, filesz:u32, memsz:u32, fileoff:u32, flags:u8 }   // R/W/X
reloc   : { offset:u32, type:u8, sym_idx:u16, addend:i32 }              // R_C6_ABS32 / R_C6_GOT32
import  : { name_off:u32, name_len:u16, kind:u8 }                        // c6os_syscall | c6os_yield | host.*
export  : { name_off:u32, name_len:u16, addr:u32 }
```

规则：

- 段内**不允许**未重定位的绝对地址；代码与数据一律通过 `R_C6_ABS32`/`R_C6_GOT32` 落位。
- loader 步骤固定：`alloc(guest_size)` → 装段（`.bss` 清零）→ 解析 import → 应用重定位 →
  **`port_icache_flush(range)`** → 建 c6os 任务（栈来自 guest 区域）→ 跳 `entry`。
  I-cache 一致性是 Xtensa/RISC 的必选项（[linux-abi-portable.md](linux-abi-portable.md) §2.1 已列为 port 契约），x86 免费但不能省接口。
- 生命周期与 wasm 对齐：`load → start →（宿主侧 step）→ exit`，退出回收 guest 区域与 fd。
  现有导出是 `c6os_module_load/start/exit/count/state`；`step` 是宿主 import `c6_wasm_module_step`，
  由内部调用而不是 c6os 导出，规范沿用这套语义但不臆造导出符号。
- wasm 后端不需要 `.c6g`：用 adapter 把 wasm module 的 `linux.syscall`/`env.uya_wasm_syscall` 映射到 §3 的同一条边界；
  **标准定义在 ABI 层，不在容器格式层**。

---

## 5. 冻结契约三：宿主能力 `host_ops`

这是"快速迁移"的关键：port 只需实现这一组函数，guest 语义全部复用。

| 组 | 必备接口（建议名） | wasm 现有对应 | S3 现状 / 要做的事 |
|---|---|---|---|
| 内存 | `guest_alloc/free`、`copy_in/out`、`range_ok` | 线性内存 + scratch 拷贝 | PSRAM 未初始化 → **先开 8MB PSRAM**；DRAM 可用约 316KB |
| 时钟/调度 | `now_ns()`、`yield()`、`sleep_ns()` | `c6_wasm_now`、协作 yield | CCOMPARE0 100Hz + c6os 抢占调度器（比 wasm 更强） |
| 控制台 | `console_write/read` | `c6_wasm_write/read` | USB-Serial/JTAG 轮询 console + shell 已有 |
| 缓存 | `icache_flush(range)` | 无 | Xtensa 必做，装段后调用 |
| FS | `fs_open/read/write/close/fstat/lseek/getcwd` | `c6_wasm_fs_*` + 内存 VFS | 需把 `C6OS_VFS=1` 打开，rootfs 用 newc cpio（工具链已有 `tools/mk-initramfs.py`） |
| NET（可选） | `socket/connect/send/recv/poll/getsockopt` | 宿主 shim + DoH | S3 WiFi 关联未通（AP/DHCP/TLS 均 0），是前置工程 |
| SPAWN（可选） | `spawn(image, fds) → task`，`wait` | 宿主 spawn + pipe + waitpid | 用 c6os 任务 + 队列实现；**不做 COW fork** |
| 信号（可选） | `deliver(sig)` | `rt_sigaction` 恒成功 | v1 只 stub；v2 在 syscall/yield 点软件投递，不做硬件 sigframe |

分层判定：`host_ops` 缺哪组，对应级别的 syscall 就返回 `-ENOSYS`，并在 conformance 表里如实标注，不许用 stub 冒充通过。

---

## 6. 冻结契约四：工具链与 conformance

### 6.1 工具链契约

- 目标三元组：`<arch>-c6os-elf`（如 `xtensa-esp32s3-c6os-elf`、`wasm32-c6os`）；复用系统交叉编译器，不造新编译器。
- libc：musl（wasm32 已有 pin 配方，`tools/wasm-linux/build-musl.sh`）或 picolibc；唯一必须改的补丁点是
  `__syscall`/`syscall_arch.h` → `c6os_syscall`，让所有 libc 调用走 §3.1 的单一入口。
- 链接产物为普通 ELF REL，再由打包器机械转成 `.c6g`（`tools/` 侧脚本，内核不解析 ELF）；
  打包器同时生成 import/reloc 表并校验 `abi_id`。
- 显式不支持：动态链接/`dlopen`/`ld.so`、glibc 二进制、x86 ELF、fork COW、mprotect/NX、ASLR、真实信号帧。
  用户代码必须可静态链接、且按本 ABI 的布局编译。

### 6.2 conformance 阶梯（固定命令 + golden guest）

沿用 [wasm-linux-generic-design.md](../wasm-linux-generic-design.md) §4 的分级，命令统一为
`make check-guest-abi-<level> PORT=<arch>`（**当前尚未实现，这是规范定义的接口**）：

| 级别 | golden guest 行为 | 判定 |
|---|---|---|
| L0 | 加载 hello → `write(1,…)` → `exit(0)` | 输出约定字符串，退出码 0 |
| L1 | 时钟/nanosleep/brk/坏 fd/errno | 与 native 输出逐行一致 |
| L2 | open/read/write/lseek/fstat/getcwd + cpio rootfs | 文件矩阵一致 |
| L3 | socket/connect/send/recv/poll | 真实回环/网络数据一致 |
| L4 | 子程序 + 管道 + wait（host spawn 桥） | 子进程输出正确 |
| L5 | 软件信号 + 协作线程 | 计数正确（可选 profile） |

每级必须同时记录 `PORT`、`abi_id`、`host_ops` 缺失项、已知偏差；`tools/wasm-abi/coverage.mjs --check`
的"名字覆盖"只能当**先决条件**，不能当 conformance 通过。

---

## 7. 新架构迁移清单（标准的目的）

拿一块新 MCU / 新 ISA 时，按序填：

1. 选 profile（先 32-bit）与 `arch_id` / `abi_id`，写 `abi/<guest-abi>/`：号表翻译、结构布局、`range_ok`。
2. 在 `port/<arch>+<soc>/` 实现 `host_ops` 必备组（内存/时钟/console/icache/FS），记录可选组是否提供。
3. 配交叉工具链：目标三元组、libc 的 `c6os_syscall` 补丁、ELF→`.c6g` 打包器。
4. 实现 `.c6g` loader（或与 wasm 相同的 adapter 层），接入 shell 的 `run`。
5. 跑 L0→L4 golden guest；**按实际达到的级别**写进该 port 的 acceptance 文档，不用 stub 冒充。
6. 跑 `check-layering` + `wasm-abi --check`，确认没有把架构字样写回 `lx/`。
7. 在 `docs/` 留一份该 port 的偏差表（缺哪些 syscall、哪些是 host 桥、安全边界说明）。

预期：熟悉内核的人新增一个架构的工作量集中在 1–3，第 5 步的 golden guest 与 6 的门禁是复用资产。

---

## 8. 明确不做

- 把 x86-64 Linux ELF / ld.so / glibc 二进制搬到 MCU（ISA 与 MMU 都不成立）；
- 在内核里塞 wasm 解释器/JIT 来复用 wasm 产物（与现有 wasm 后端设计相反；如确实需要，是另一条独立路线）；
- COW fork、mmap 文件映射、mprotect/NX、ASLR、硬件信号帧、ptrace、多租户隔离；
- 把本规范和 `linux-full` 的 `lx_abi` 表强行合并：两者只有规划中的 `lx/` 语义核心可共享，字节级契约必须分开。

## 9. 与现有代码的关系（落地映射，供讨论）

| 规范条目 | 现有可复用资产 |
|---|---|
| `c6os_syscall` 单一入口 | `abi/wasm-linux/wasm_syscall.c6` 的 `lx_syscall_wasm` + 统一 dispatcher |
| 号表/布局/errno | `abi/wasm-linux/wasm_abi.h`、`tools/wasm-abi/`、生成的 coverage 表 |
| 指针校验 | `wasm_syscall.c6:87-98` 的 `range_ok` |
| host_ops | `c6_wasm_write/read/now/exit/fs_*/socket_*`（`wasm_syscall.c6:29-54`） |
| 模块生命周期 | `c6os_module_load/start/exit/count/state` + 宿主 `c6_wasm_module_step` |
| `.c6g` loader | 无；需新写（这是 S3 与 wasm 的真正差距） |
| FS rootfs | `kernel/romfs.c6` + `tools/mk-initramfs.py`（newc cpio） |
| 调度/任务 | c6os `LOS_Task*` + S3 抢占式 tick（wasm 侧是协作式） |
