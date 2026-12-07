> **已归档（2026-12-07）**：本文件描述的是「草案 v2」的 x64lang → c6os 贯通设计，现行文档是 [docs/x64lang-c6os-contract.md](../x64lang-c6os-contract.md)。

# x64lang → c6os 贯通设计（草案 v2）

## 目标链路

```text
x86_64 Linux ELF
  │ x64lang lift（guest 内存保持 x64 布局）
  ▼
wasm32 模块（“cos-linux-app”，只导入 linux.syscall）
  │ linux.syscall(nr:i64, a1..a6:i64) -> i64，x64 号/参数/返回/结构
  ▼
c6os（wasm 端口首先；同一 ABI 语义与号表覆盖 native 端口）
```

规范文本：`docs/c6os-linux-abi.md`（v0：x64 号、64-bit 字、-errno）。x64lang
只负责布局与 `x64_addr()`；c6os 只实现规范 ABI；两者以导入签名 + 号表契约相接。

## 范围决策（草案，待用户确认）

1. **本 worktree 只提交 c6os 侧改动**：ABI 单一来源、`linux.syscall` i64 入口、
   装载/宿主桥、验收门禁。x64lang 是独立仓库（`/media/winger/_dde_data/x64lang`，
   侦察期间正被其它会话修改），其改动以契约文档 + 补丁清单交付，不在本仓提交。
2. **端到端验收用“x64lang 形状”的合成 guest**：一个 wasm32 模块，只导入
   `linux.syscall`(i64×7)、导出 `_start`/`memory`，用 x64 号发起
   write/exit/clock_gettime/brk。先在 c6os 宿主跑通，再交给 x64lang 真产物复用。
3. **内存模型先跨内存拷贝**：guest 与 c6os 各自线性内存，宿主桥按指针参数
   拷入/拷出（现有 uya 桥就是这种模式）。共享内存（guest `--import-memory`
   指向 c6os 内存）作为性能优化后置；c6os 现有 2 MiB 内核内存上限也不足。
4. **两套号表并存，语义不混**：
   - `linux.syscall`（新，x64lang/规范）：x64 号 + 64-bit 字 + x64 内核结构；
   - `env.uya_wasm_syscall`（legacy，uya-agent）：现行混合号（send=44/recv=45/
     sendto=46/recvfrom=47），**原样保留**，避免破坏 B2/B3/B5 回归；
   - 两者共用 c6os 内部 VFS/socket 实现，但入口/号表/结构转换各自独立。
   `abi/wasm-linux/wasm_abi.h` 的 `WASM_LX_SYS_*` 明确标注为 legacy ABI，
   不再声称与 x64 一致；x64 权威表在新头文件里。
5. **多架构现实**：仓库当前只有 x86_64、wasm32、rv32（bare）、s3（Xtensa）、
   sim 五个 port；**没有 rv64/arm32/arm64**。本轮先把 ABI 语义/号表统一到
   x86_64 + wasm，rv64/arm 端口作为后续独立里程碑（新建 port 是大工程）。


## 交付状态（已验证，2026-12-02）

| 里程碑 | 提交 | 证据 |
|---|---|---|
| 规范/设计文档 | `e0ad4d0` | §6 内核缓冲口径、§4.1 native 超集策略 |
| M1 单一号表 + 门禁 | `7e49292` | `check-tables: ok header=375 doc=89 native-cases=180 gaps=14 legacy=29`；`make -n x86` rc 0；`linux/sys.c` clang x86_64-elf rc 0；`cc probe + run` → `PROBE-OK` |
| M3 合成 guest 端到端 | `236d638` | `PASS: wasm-linux-abi x64lang-shaped guest`；53 B stdout；`-EINVAL/-ENOSYS/-EFAULT` 边界 |
| x64lang 变体补丁 | `503ba62` | 在干净 clone `72a8bb5` 上 `git apply` → `./build.sh` 通过；imports 恰好 `[{"module":"linux","name":"syscall"}]`；hello 27 B、exit 0；默认构建仍 10 个 env import |
| M2 规范 i64 入口 | `cba66eb` + `0610d45` | `linux_syscall`(7×i64) + `linux_exit_code`；`check-linux-syscall.mjs` 48 checks、`linux_syscall_arity=7`；`check-probe.mjs` 两半 PASS；`check-wasm-core/load` 用 pin 工具链 PASS |
| M4 契约 + 真产物验收 | `f2423f8`、`775c8d0` | 真 x64lang `hello-linux-abi.wasm`（5825 B，sha256 `c480fec9…93acdc`）经 c6os：`imports=linux.syscall` 一条、`stdout` 27 B 逐字节 `hello from c6 x64 frontend\n`、`exit(60)` → sentinel 0、内核 `linux_exit_code()=0` |

复现（x64lang 产物需先按其仓库打 `tools/x64lang/linux-abi-variant.patch`）：

```sh
make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak
WASM_LINUX_ABI_GUEST=<x64lang>/build/hello-linux-abi.wasm \
  node tools/wasm-linux-abi/run-x64lang-guest.mjs
```

## 尚未完成（下一轮）

1. **M5 native**：`linux/sys.c` 的 14 个规范缺口（12 xattr + get_robust_list +
   syslog）、`termios` 36 字节内核缓冲、`stat` 时间戳/uid/gid/nlink、
   `ppoll` 非零超时、私有号 0x2c6–0x2d3 占用 x64 号空间。
2. **wasm 规范入口的后续号**：`ioctl` 的 36 字节 termios（现转发 legacy 60）、
   socket 族（44=sendto/45=recvfrom/46=sendmsg/47=recvmsg 的指针拷贝）、
   `ppoll/newfstatat/readv/getdents64`。
3. **fd 2 分流**：`c6_wasm_write` 不区分 fd，x64lang trap 诊断会混入 stdout。
4. **真实大二进制**：`uya-agent --version`、TUI 的指令覆盖/IR 体积/号集未实测。
5. **rv64/arm32/arm64**：端口不存在，新建 port 是独立里程碑；rv32/s3/sim 不编
   `linux/`，本轮不承诺。

## 现状（设计期侦察快照，部分已被上面的 M1/M2 交付取代）

- **规范 vs 头文件冲突**：`docs/c6os-linux-abi.md` 是 x64 号 + 64-bit 字，但
  `include/c6os-linux-abi/c6os_linux_abi.h` 仍是 asm-generic 号
  （read=63/write=64/openat=56）+ 32-bit 字 + ILP32 结构，且**只是 probe.c 在用**；
  `abi/wasm-linux/wasm_abi.h` 另写一套 **legacy uya-agent 号表**
  （send=44/recv=45/sendto=46/recvfrom=47，供现有 `env.uya_wasm_syscall`
  路径使用，必须保留）；x64 权威表实际在 `include/c6os/linux_abi.h`
  （181 个 `LX_SYS_*`，179 个已验证与真实 `unistd_64.h` 相等）。规范 §10.5
  要求的 `tools/c6os-linux-abi/check-tables.mjs` 不存在。
- **c6os native（x86_64）**：`linux/sys.c` 一个 switch 分派 **180 个 x64 号**
  （179 个与真实 `unistd_64.h` 相等），入口 `LxRegs`（rdi/rsi/rdx/r10/r8/r9）
  经 `int 0x80` 与 `syscall` 两条门进入；能直接装载运行未修改的静态 Linux
  ELF（`make check-linuxabi-l2`）。对规范 §4：**75 号一致、14 个缺失**
  （12 个 xattr + get_robust_list + syslog）；反向实现 §4 之外的 105 个号
  （fork/clone/ptrace/futex/listen/accept/epoll…）。
  - 已知偏差：`termios` 落点 60B + ispeed@36（x64 内核 36B / glibc 60B 两边都不对）；
    `stat` 无时间戳/uid/gid、nlink 恒 1；`ppoll` 非零超时退化为无限等待；
    `umask` 恒 022 不记录；`inotify_*` 假装成 eventfd；私有号 0x2c6–0x2d3
    占用 x64 号空间（违反 §8.5）；`sigaction` 实现 32B（与 Linux 内核一致，
    而规范 §6 写 152B —— 文档需澄清 syscall 缓冲 vs libc 结构）。
- **c6os wasm**：`abi/wasm-linux/wasm_syscall.c6` 覆盖规范 §4 的 24/89
  （2 个 no-op stub），经 `lx_syscall_wasm` 暴露；现存接线是旧
  `env.uya_wasm_syscall`，不是 `linux.syscall`；其入口已是 `(i64×7)->i64`。
- **x64lang**：`wasm/x64_runtime.c` 现在只有约 12 个 `env` 宿主函数，无
  `linux.syscall` 导入；lift 容量（SYM_MAX/MAX_FUNCS）是已知硬限制。
- 覆盖率工具：`node tools/wasm-abi/coverage.mjs --check` 通过但报 2 处号漂移，
  末行 `implemented=27 stub=2 missing=304`。它只证明“分支名存在”，不证明号/结构。

## 分解

### M1 — ABI 单一来源与门禁

- 修正 `include/c6os-linux-abi/c6os_linux_abi.h`：x64 号表、64-bit 字、x64 结构
  （stat 144 / timespec 16 / iovec 16 / pollfd 8 / msghdr 56 / sigaction 32 内核口径）。
- `include/c6os/linux_abi.h` 改为从该头派生 `LX_SYS_*`；`abi/wasm-linux/wasm_abi.h`
  删除自写号表，只保留 WASM 常量与布局别名。
- 新建 `tools/c6os-linux-abi/check-tables.mjs`：解析 规范文档表 / 唯一头文件 /
  `linux/sys.c` 分支 / `wasm_syscall.c6` 分支，断言号值一致、文档 §4 全覆盖、
  结构大小有 `_Static_assert`、未收录分支落到 -ENOSYS。

验收：`node tools/c6os-linux-abi/check-tables.mjs --check` 通过；
`node tools/wasm-abi/coverage.mjs --check` 无漂移；`make check-x86` 不回归。

### M2 — c6os wasm 的 `linux.syscall` 入口

- `c6os.wasm` 导出 `linux_syscall(i64 nr, i64 a1..a6) -> i64`（宿主把它绑成
  guest 的 `linux.syscall` 导入），号/返回/结构按规范；未实现 → `-ENOSYS`。
- 覆盖顺序（hello 链）：write / exit / exit_group / brk / clock_gettime /
  getpid / gettid → openat / read / close / fstat / lseek / getcwd →
  ioctl / fcntl / ppoll / getdents64 → mmap / munmap / execve。
- 修 `sendto/recvfrom` 号漂移；删除/隔离非 x64 号（send/recv/poll/dup2 视需要）。

验收：新增 `make check-wasm-linux-abi`：node harness 直接调用 i64 入口，断言
号表、`-ENOSYS` 边界、x64 结构偏移（stat/timespec/iovec/pollfd）；不回归
`make check-wasm-core`。

### M3 — 装载与宿主桥

- 合成 guest（只导入 `linux.syscall`、`_start` 写内存后 exit）经宿主装载进
  c6os，指针参数跨内存拷贝；验证 stdout 字节精确。
- 文档化两种绑定：c6os 内 `c6os_module_load`（宿主 instantiate）与独立宿主桥。

验收：`make check-wasm-linux-abi` 含合成 guest 端到端用例；
`make check-wasm-load` 不回归。

### M4 — x64lang 契约交付

- 产出 `docs/x64lang-c6os-contract.md`：导入签名、x64 号表（引用 M1 单一来源）、
  指针语义（x64_addr 后是 wasm 偏移）、可用调用与 -ENOSYS 清单、结构不转换、
  i64/i32 混用规则、测试命令。
- 若 x64lang 侧窗口允许，给出 `x64_runtime.c` + lift 输出改动的补丁清单。

验收（本仓可验部分）：合成 guest 与契约一致；x64lang 侧验收由其仓库会话执行，
本会话只记录跨仓状态。

### M5 — 多架构语义统一

- 现状只有 x86_64 + wasm 真正实现 Linux ABI；rv32/rv32bare/s3/sim 不编 `linux/`。
- 先做：号表/结构单一来源对 native 生效；`check-tables.mjs` 覆盖 `linux/sys.c`。
- 新建 rv64/arm32/arm64 端口是独立大工程，本轮不承诺。

## M2 技术要点（实施记录：最终落在 `abi/wasm-linux/wasm_linux_abi.c6`，7×i64）

- **入口形态**：`c6os.wasm` 新增导出 `linux_syscall(i64 nr, i64 a1..a6) -> i64`
  （Makefile `WASM_CLANGFLAGS` 加 `-Wl,--export=linux_syscall`）。宿主把它绑成
  guest 的 `linux.syscall` 导入；**不能**把导出直接绑给 musl i32 guest
  （导入类型严格：i32×7≠i64×7），musl/legacy 路径继续走
  `lx_syscall_wasm` + 宿主适配。
- **新入口独立实现**：放在 `abi/wasm-linux/wasm_linux_syscall.c6`（或同文件的
  独立函数），复用 fd/对象表与 `c6_wasm_*` host import；**不改** legacy
  `wasm_syscall` 分支与 `wasm_abi.h` 的 uya 号（44/45/46/47）。
- **号语义**：新入口按 x64 号；`nr` 高 32 位非 0 → `-EINVAL`；指针参数高 32 位
  非 0 或越界 → `-EFAULT`；未收录 → `-ENOSYS`（不做近似成功）。首个子集：
  write/read/close/openat/fstat/lseek/getcwd/brk/clock_gettime/getpid/gettid/
  exit/exit_group/set_tid_address；exit 类由宿主桥先调内核记账再抛
  `GuestExit` sentinel 展开 guest 栈。
- **guest 内存归属**：`brk`/`mmap` 不能转发给内核（c6os 的 brk 是内核堆）；
  由宿主在 guest 线性内存里实现并返回 guest 偏移。跨内存桥按规范化的
  per-syscall 指针/结构表拷贝参数（write/read 的 buf、openat 的 path、
  fstat/clock_gettime 的出参、getcwd 的 buf）。
- **结构**：fstat 144、clock_gettime/gettimeofday 16、getcwd 含结尾 NUL、
  stat 按 x64 偏移。termios 按 36 字节内核缓冲（不是 legacy 的 60）。
- **验收**（`make check-wasm-linux-abi`，node 直接驱动内核）：
  1) `WebAssembly.Module.exports` 含 `linux_syscall`；
  2) `nr=9999 → -ENOSYS`、`nr=2^32 → -EINVAL`、坏指针 → `-EFAULT`；
  3) write 字节经 `c6_wasm_write` 精确捕获；clock_gettime 写 16 字节；
     fstat 写 144 字节；getpid/gettid；getcwd 含 NUL；
  4) exit/exit_group 的 sentinel 行为；
  5) 合成 guest（只导入 `linux.syscall`、`_start` 写后 exit_group）端到端。
- **工具链**：默认 `WASM_C6` 指向无 wasm32 target 的 c6c 0.6.7，干净构建必挂；
  取证实测用 `WASM_C6=/home/winger/.c6os/bin/c6.bak`。这是环境 pin 问题，
  单独记录、不在 ABI 改动里硬编码。

## 风险（设计期记录，均已核实）


1. 两套实现分叉（`linux/sys.c` vs `wasm_syscall.c6`）：先统一号表/结构，再逐调用
   对齐语义，不强行共享代码。
2. 跨仓库协作：x64lang 正被并发修改；契约必须按签名/行为写，不引用其行号。
3. wasm32 无页保护/线程：mmap/mprotect/futex 只做 v0 子集，不阻塞 hello/TUI。
4. `termios`/`sigaction` 口径需文档决策（内核缓冲 vs libc 结构），否则 wasm 与
   native 会各写一套。
5. 结构布局必须 x64（stat 144、timespec 16），普通 wasm32 ILP32 结构不得传入。
