> **已归档（2026-12-07）**：本文件描述的是Linux ABI 共用层（OSAL）的设计稿（未施工），现行文档是 [docs/linux-abi.md](../linux-abi.md)。

# Linux ABI 共用层（OSAL）设计与可行性结论

> 状态：**设计稿（未施工）**。回答的问题：`wasm-linux-abi` 与 `x64-linux-abi`
> 能不能抽象出 OSAL 层、提取公共代码，以便以后移植架构，并保证不同 Linux ABI
> 在 c6os 上的一致性？
> 关联：[linux-abi-portable.md](linux-abi-portable.md)（full profile 的 lx/ 分层）、
> [c6os-guest-abi-spec.md](c6os-guest-abi-spec.md)（guest profile + host_ops 规范草案）、
> [linux-abi.md](../linux-abi.md)（x86-64 实例）、
> [wasm-linux-generic-design.md](../wasm-linux-generic-design.md)、
> [wasm-backend-design.md](../wasm-backend-design.md)、
> [wasm-linux-abi-gaps.md](wasm-linux-abi-gaps.md)

---

## 0. 结论先说

**能，但不能把两套实现合并成一份代码。** 现状不是"两个 ABI 后端"，而是
**三套独立实现**：

| 实现 | 位置 | 语言 | 角色 |
|---|---|---|---|
| x64 personality | `linux/` 21,623 行 + `port/x86_64/` 3,972 行 | C | c6os 内建、有 MMU/进程/信号 |
| wasm-c6 ABI | `abi/wasm-linux/` 752 行 + `port/wasm/` | c6（→C/IR） | c6os 内建、宿主委托、无进程 |
| wasm-JS 宿主 | `tools/wasm-linux/` 6,257 行 + `web/alpine/*` | JavaScript | 独立 hosted 模拟器，**不经过 c6os** |

正确的抽法是**三层**，而不是"一份公共 .c"：

```
abi/<abi>/     号表 + 结构布局 + 帧/入口访问器 + 参数形状适配    每 ABI 一份（小）
      │
lx/            ABI 无关 Linux 语义核心：fd/对象表、等待/超时、时间、
      │        termios 状态、路径/VFS 前端、socket 前端、poll、errno
      │
lx_host.h      OSAL 服务面（host_ops）：内存/uaccess、时钟、睡眠、
      │        task/spawn/wait、fs、tty、net、entropy、icache、module
      ▼
backend         x64: port_* + 可选 kernel VFS/SAL | wasm-c6: env.c6_wasm_*
                | 未来 MCU: kernel VFS + port 驱动 | wasm-JS: 独立实现（只共享表/用例）
```

三条判断：

1. **一致性靠"同一套表 + 同一套 conformance 判定"，不靠同一份代码。**
   JS 宿主无法复用 C/c6 代码，只能消费生成的常量表和 golden 用例；c6 与 C
   之间可以共享 C 交集代码（已实测 `c6c --emit-ctu -x c` 能把纯 C 编成 C，
   见 §3.6）。
2. **今天就能做、风险最低的第一步是 UAPI 单源**：号表/结构布局/errno 已经
   三份手抄且已经漂移（证据见 §2.4，例如 `send/recv`、`sendto/recvfrom` 的
   编号与 x86-64 Linux 不一致，`stat` 有 144B/104B 两种）。这一步不改任何
   行为，只把"事实"收敛到一处并加门禁。
3. **最大的障碍不是分层，是进程/地址空间模型和语言边界**。x64 有真
   fork/COW/信号帧/页表，wasm-c6 没有；wasm-JS 又有自己的一套。OSAL 只能
   共享"无能力依赖"的语义（29 个 wasm 子集里 A+B 共 26 个），进程/信号/
   地址空间必须按 profile + 能力位裁剪，不能假装统一。

**建议先做的试点**（不改行为、可独立验收）：
`P1 UAPI 单源 + check-abi-uapi` → `P2 fd/对象表抽到 lx/` → 再谈 `lx/` 全量。
不要一上来就搬 `linux/` 全目录：A1（21k 行去架构化）从未开工，且单独做完
也仍不能给 wasm 复用（wasm 没有 `kernel/` 可调，必须先有 `lx_host` 服务面）。

---

## 1. 现状证据（代码清点）

### 1.1 x64 personality：`linux/` + `port/x86_64/`

- 17 个 `linux/*.c`，21,623 行；`port/x86_64/` 中与 ABI 直接相关约 2,943 行
  （`mmu.c` 1,483、`linux.c` 622、`irq.c` 437、`console.c` 329）。
- syscall 入口链：`port/x86_64/user_entry.S:88` → `x86_syscall_dispatch`
  （`port/x86_64/linux.c:428`）→ `lx_syscall`（`linux/sys.c:2927`）→
  `lx_syscall_do`（`linux/sys.c:1221`）→ `switch (nr)`（`linux/sys.c:1240`）。
- **180 个唯一 `LX_SYS_*` case**（定义 182，`send`/`recv` 无独立 case）。
- **`linux/` 不跑在 `kernel/task.c6` 上**：它自带调度器（`linux/proc.c` 的
  `g_cur`/`pick_next_`/`lx_sched_preempt`），`grep port_task_ linux/*.c` 为 0。
- 真正跨 C↔c6 的边界只有两条：`LOS_Fs*`（`kernel/fsapi.c6`，`fs.c` 大量引用）
  和 SAL（`include/los/sal.h`，`linux/socket.c:49-51`）。这两条就是未来
  `lx_host` 的现成落点。
- 既有接缝：
  - `OsFileOps`/`LxDev`/`LxOsFile`（`include/c6os/linux_dev.h:25-49`）**只覆盖
    /dev 字符设备**（`linux/dev.c`、`fb.c`、`drm.c`、`evdev.c` 消费者）；
  - fd 表在 `linux/fdt.c`（202 行，`LxFdTab`，`lx_fdtab_*`），**不在 fs.c**；
  - `port_as_*`（地址空间）、`port_user_*`（入口/FPU）、`port_phys_*`（物理页）
    是 port 契约，x86 专有部分集中在 `port/x86_64/`。
- 寄存器泄漏集中在 4 个文件：`sys.c` 288 处 `r->`（其中 283 处只是
  `r->rax = …` 返回惯例，参数读取只有 6 行 `sys.c:1222-1235`）、`sig.c` 35、
  `proc.c` 15、`ptrace.c` 15；其余 13 个文件 0。
- 字节级硬编码：`stat` 144B（`linux/fs.c:1190`）、`rt_sigframe` 1280B
  （`linux/sig.c:35`）、termios 60B（`linux/tty.c:373-405`，注意 x64 的
  `TCGETS` 实际写的是内核 44B 布局的字段位置，见 §2.4）、auxv
  （`linux/elf64.c:51-70`）。

### 1.2 wasm-c6：`abi/wasm-linux/` + `port/wasm/`

- `abi/wasm-linux/wasm_syscall.c6` 752 行，单一 if 链分发；
  `lx_syscall_wasm(nr,a0..a5)`（`:751`）是宿主 shim 唯一入口。
- **29 个 syscall**：read/write/close/fstat/poll/lseek/brk/rt_sigaction(no-op)/
  rt_sigprocmask(no-op)/ioctl/dup/dup2/dup3/nanosleep/getpid/socket/connect/
  send/recv/sendto/recvfrom/getsockopt/exit/fcntl/getcwd/gettimeofday/gettid/
  clock_gettime/openat；其余 `-ENOSYS`（`:746`）。
- 号表是 **x86-64 号**（`wasm_abi.h:14-76`），但数值已经错位：`send/recv=44/45`
  在 x86-64 上实际是 `sendto/recvfrom`，`sendto/recvfrom=46/47` 实际是
  `sendmsg/recvmsg`；x64 侧 `send/recv=64/65` 则是 `semget/semop`（x86-64
  没有独立 send/recv 号）。`#ifndef LX_SYS_*` 守卫（`wasm_abi.h:17`）恒成立，
  因为它没有 include `linux_abi.h`，所以这份表无条件生效。
- fd/对象表：256 描述符槽 + 128 对象槽（`wasm_syscall.c6:59-232`），
  `dup` 复制描述符、`close` 最后一个引用才关宿主对象；`fd_alloc_desc` 从 255
  **向下**找（`:178-191`，为避开宿主 fd 号），与 Linux 的"最低可用"不同。
- 指针校验：`range_ok` 对 2 MiB 常量判 `[0,WASM_MEM_LIMIT)`（`:87-98`），
  无权限位/无页保护；`port/wasm/c6os_wasm.c6:200-208` 还有第二份
  `mem_range_ok`。
- 阻塞模型：`nanosleep` 直接 `os_tick_advance(ticks)`（`:721-723`），`poll` 的
  timeout 被 `(void)` 丢弃（`:577`）；真等待在宿主 `c6_wasm_poll_get`。
- 服务全部委托宿主导入：`c6_wasm_write/read/now/exit`、`c6_wasm_fs_*`、
  `c6_wasm_socket_*`、`c6_wasm_module_*`（声明见 `:29-54`）。

### 1.3 wasm-JS：`tools/wasm-linux/`（hosted profile）

- `linux-host.mjs` 4,754 行 + `vfs.mjs` 1,503 行；guest 导入
  `linux.syscall`（asm-generic 号）、`linux.fork`（Asyncify）、
  `linux.sigaction`、`linux.get_thread_area`。
- dispatch 约 **102 个 case**（`linux-host.mjs:4276-4502`），含 2 个宿主扩展
  （1000 host exec、1001 PTY pair）。
- 进程模型：每进程独立 `WebAssembly.Instance` + 线性内存 + fd 表 + 信号表；
  Asyncify fork（`linux-host.mjs:4586-4613`）、execve（`:3741`）、wait4（`:3751`），
  clone 故意 ENOSYS；PTY/termios（`:2540-3309`）、procfs（`:480-720`）、
  loopback/relay socket（`:1784-2173`）。
- VFS：`vfs.mjs` 的 fd 表（`fds[]` + refs，`:256-421`），`kstat` 用
  **104B musl-wasm32 布局**（`vfs.mjs:571`、`linux-host.mjs:2770`）。
- uaccess 是直接读写 guest 线性内存（`checkRange/getBytes/putBytes`，
  `linux-host.mjs:1649-1662`），与 wasm-c6 的"跨内存 scratch 拷贝"不同。
- **完全不经过 c6os 内核**：`grep c6os\|c6_wasm tools/wasm-linux/*.mjs` 0 命中；
  唯一边界是 V4 构建链用它当"宿主"跑 c6 工具（`tools/wasm-v4/`），
  以及 `tools/wasm-linux/run-c6os-hello.mjs` 把 asm-generic 号翻成 x86-64 号
  送进 `lx_syscall_wasm`（跨内存用 0x180000 scratch）——**这就是"共享核心
  可以同时服务两套号表"的现成原型**。

### 1.4 两套 wasm 路径的关系与"正统"问题

- 路径 A（c6）是 **c6os 内建**：运行在 c6os 的协作调度器里，服务靠宿主。
- 路径 B（JS）是 **hosted 模拟器**：功能最全（BusyBox/Alpine、fork、PTY、
  procfs、信号），但不是 c6os。
- 二者零共享代码、号表不同（x86-64 vs asm-generic）、`stat` 不同
  （144B vs 104B）。**必须先裁决"哪条是 c6os 的 wasm 内建 ABI"**，否则
  公共层会同时被两套语义拉扯。本设计的建议见 §3.1。
- 现成的跨 ABI 适配器原型：`tools/wasm-linux/run-c6os-hello.mjs`（见上）。

### 1.5 已存在的"OSAL 雏形"（不要另起名字）

- `OsFileOps`（`include/c6os/linux_dev.h:25-32`）：只有 6 个回调，名字带
  `Lx*`，且只服务 /dev。
- 内核 VFS `OsFile`/`os_vfs_file_*`（`include/c6os/vfs.h`）：c6 侧文件表 +
  romfs/ramfs/fatfs 后端，`refs` 已支持 dup。
- `c6os-guest-abi-spec.md` §5 的 `host_ops`：内存/时钟/控制台/icache/FS/NET/
  SPAWN/信号 八组，**规范草案、未实现**，但形状可直接复用。
- `port_*`（`include/c6os/port.h`）：地址空间、用户入口、物理页、tick、
  console——x64 后端已经在用。

---

## 2. 可共享性判定：A / B / C

以 wasm-c6 已支持的 29 个 syscall 为样本（x64 全量 180 个里，进程/内存/信号
类大多属于 C 类，见下）：

### 2.1 A 类：语义相同，只需一次后端操作（15/29）

`read` `write` `close` `dup` `dup2` `dup3` `fcntl` `lseek`
`clock_gettime` `gettimeofday` `send` `recv` `getcwd` `getpid` `gettid`

这些可以进 `lx/` 共享核心；每 ABI 只留"参数形状适配"（例如 x64 的
`gettimeofday` 64 位指针 vs wasm 32 位；wasm-JS 的 `_llseek` 5 参 vs
`lseek` 3 参）。

### 2.2 B 类：语义可统一，但需要 OSAL 操作（11/29）

`ioctl`（TCGETS/TCSETS/TIOCGWINSZ）、`openat`、`fstat`、`poll`、
`nanosleep`、`socket`、`connect`、`sendto`、`recvfrom`、`getsockopt`、
`rt_sigprocmask`

所需的 OSAL 操作（来自三处实现的并集）：

```
osal_mem:   alloc/free, copy_in(guest_ptr,len,buf), copy_out, range_ok(ptr,len)
osal_time:  realtime_ns(), monotonic_ns(), sleep_ns(ns)
osal_task:  self_pid(), self_tid(), spawn(image,argv,fds)->handle, wait(handle,&status), exit(code)
osal_fs:    open(dirfd,path,flags,mode)->h, read(h,buf,len), write, seek(h,off,whence,*out),
            stat(h, OsalKstat*), getcwd(buf,cap), readdir(h,...), close(h)
osal_tty:   getattr(h, termios[60]), setattr(h, termios[60]), winsize(h,*rows,*cols)
osal_net:   socket(domain,type,proto)->h, connect, send, recv, sendto, recvfrom,
            getsockopt, set_nonblock(h,on), close(h)
osal_poll:  poll_one(h,events)->revents, wait_until(deadline_ns)->{0 超时,1 就绪,2 被信号打断}
osal_sig:   deliver(sig) / set_mask(mask) / action(sig)->{ignored,handled}
osal_entropy: random(buf,len)
osal_cache: icache_flush(va,len)
osal_module: load/start/step/exit（wasm 专用，可选）
```

**命名注意**：`kernel/` 已占用 `os_*` 前缀（`os_task_*`、`os_vfs_*`、
`os_display_*`、`os_panel_*`），OSAL 服务面统一用 **`osal_*`**，不要复用
`os_*`，否则会和内核 API 撞名。

`osal_fs_stat` 的中间表示 `OsalKstat` 必须是**ABI 无关**的（例如 mode/size/
times 等中性字段），再由 `abi/<abi>/` 负责写成 144B 或 104B——这是 §2.4 的
直接教训。

### 2.3 C 类：架构性不同，不能假装统一（3/29 + 其余大头）

- `brk`：x64 真 VMA+页表；wasm-c6 固定 2 MiB 窗口记账；wasm-JS 用
  `memory.grow`。三者的 ENOMEM 来源不同。
- `exit`：x64 "结束线程/线程组 + 父进程回收"；wasm-c6 "协作退出 + 宿主读码"；
  wasm-JS "异常展开 + wait4"。状态传播载体不同。
- `rt_sigaction`：x64 32B `k_sigaction` + 真投递；wasm-c6 恒成功；wasm-JS
  24B + 同步回调。布局与投递模型都不同。
- 其余不可共享：寄存器帧/入口汇编、ELF/auxv、`rt_sigframe`、页表/COW/
  mprotect、抢占、设备/图形栈（fb/drm/evdev/ATA/e1000）、`stat` 的字节布局、
  termios 的行规程实现（60B 结构可共享，编辑器语义不行）。

### 2.4 已经发生的漂移（P1 的直接证据）

| 项 | x64 | wasm-c6 | wasm-JS |
|---|---|---|---|
| `send`/`recv` | 64/65（x86-64 实为 semget/semop；无独立号） | 44/45（实为 sendto/recvfrom） | asm-generic 206/207 为 sendto/recvfrom，无 send/recv |
| `sendto`/`recvfrom` | 44/45 | 46/47（实为 sendmsg/recvmsg） | 206/207 |
| `stat` 大小 | 144B（`fs.c:1190`） | 144B（`wasm_abi.h:195-213`） | 104B（`vfs.mjs:571`） |
| errno 数量 | 35（`linux_abi.h`） | 12（`wasm_abi.h:79-104`） | 第三份（`vfs.mjs:48-90`） |
| termios | `TCGETS` 写内核 44B 布局字段（`tty.c:373-405`），却按 60B 校验 | 60B glibc 布局（`VMIN@23/VTIME@22`） | 60B + 真 host tty |
| fd 分配 | 最低可用（`fdt.c:174`） | 从 255 向下（`wasm_syscall.c6:178`） | 最低可用（`vfs.mjs:296`） |
| dup 的 offset | `*nf=*of`，pos 独立（`proc.c:3158`，偏离 Linux 共享 open file description） | 对象共享，pos 共享 | 描述符共享 |
| `poll` timeout | 真等待+超时 | 丢弃 timeout | Asyncify/Atomics 等 |
| `nanosleep` | 1ms 切片+让出，上限 1000ms 静默缩短 | `os_tick_advance` 伪时间 | asm-generic 101 未实现 → ENOSYS |

已有工具 `tools/wasm-abi/coverage.mjs` 已内嵌 x86-64（约 360 项）与
asm-generic 号表、并已报警 `sendto/recvfrom` 两条漂移（README:53-60），
是 P1 门禁的直接基础。

---

## 3. 目标分层与契约

### 3.1 两个 profile，一套语义（沿用并修正既有规范）

| profile | 适用 | 可执行文件 | 有 MMU/进程/真信号 | 谁实现 |
|---|---|---|---|---|
| `linux-full` | x86_64（将来 rv64） | ELF64 + ld.so | 是 | c6os 内核 + port |
| `c6os-guest` | wasm32（将来 Xtensa/rv32） | wasm module / `.c6g` | 否 | c6os 内核 + host 导入 |
| `hosted`（新提法） | wasm-JS（Alpine 工具链） | wasm32-linux | 否（宿主模拟） | JS 宿主，**不经过 c6os** |

建议裁决：

1. **`c6os-guest`（路径 A）是 c6os 内建的 wasm ABI**，是 `lx/` + `lx_host`
   的接入目标；uya-agent 继续走它的 x86-64 号 profile（兼容保留，不改号）。
2. **`hosted`（路径 B）保留为工具链宿主/参考实现**，不强行并入 c6os；它通过
   **生成的 UAPI 表 + conformance 用例**与 A 保持一致，而不是共享代码。
3. 两个 profile 共享 syscall 名字、语义、`-errno`、中性结构语义、`lx/`
   实现；**不共享**帧、ELF/auxv、sigframe、页表、地址布局、号表数值
   （沿用 `c6os-guest-abi-spec.md:38-41` 的既有裁决，本设计补充 hosted）。

### 3.2 分层与硬规则

```
guest（Linux 程序）
   │  syscall 入口（x86 int80/syscall；wasm import；.c6g import）
   ▼
abi/<abi>/     号表(每 ABI 一份) + 布局写入器 + 参数形状 + 帧访问器
   │  只做"取参数/写返回值/编解码结构/校验指针"，无策略
   ▼
lx/            ABI 无关语义：syscall 实现、fd/对象表、VFS 前端、socket 前端、
   │           等待/超时、时间、termios 状态、errno
   ▼
lx_host.h      OSAL 服务面（§3.4），无 Linux 结构体、无 syscall 号
   ▼
backend        port_* + 可选 kernel VFS/SAL | wasm env 导入 | JS 宿主(独立)
```

硬规则（扩展 `linux-abi-portable.md:66-72`）：

1. `lx/` 里不出现寄存器名/架构指令/ELF 头/绝对地址常量/`stat` 字节布局。
2. `abi/` 里不出现策略（不找文件、不调度、不分配页）。
3. `lx_host.h` 里不出现 syscall 号、Linux 结构体、`-errno` 之外的 Linux 约定。
4. `port/` 里不出现 Linux ABI 字样。
5. JS 宿主侧不假装是 c6os：它只消费生成的表，并在 conformance 中标注
   `hosted`。

### 3.3 表与号：每 ABI 一份 sysent，不做"共享表 + 号翻译"

`lx/` 导出一批语义函数，签名统一为：

```c
/* lx/lx_sys.h —— 语义函数只看中性参数，不看寄存器/帧 */
typedef struct LxTask LxTask;
typedef i64 (*LxSysFn)(LxTask *t, const u64 a[6]);
```

每个 `abi/<abi>/` 有一张 `{ nr, name, fn }` 表，表项直接指向共享实现，
ABI 私有 wrapper 只吸收参数形状差异（lseek 3 参 vs `_llseek` 5 参、dup2 在
asm-generic 无号、clock_gettime 的 time32/time64 双入口、send/recv 实际
不存在等）。

理由（来自 W5 的逐项比对）：四类参数形状差异无法用一个翻译层吸收，且
"每 ABI 一表"能把错误局部化，并可用"表项数 vs 头常量"的 grep 门禁拦住
（当前 `wasm_abi.h` 的错位就是没有这层门禁）。

### 3.4 OSAL 契约草案（`lx_host.h`）

分 10 组；缺组 → 对应 syscall 返回 `-ENOSYS`，并在 conformance 表里记录，
**不许用 stub 冒充通过**（沿用 `c6os-guest-abi-spec.md:169`）：

```c
/* ---- 句柄与中性类型 ---- */
typedef u64 OsalHandle;        /* 文件/设备/socket/进程句柄；0 = 无效 */
typedef struct OsalKstat {     /* ABI 无关的 stat 中间表示 */
    u64 dev, ino, nlink, size, blocks;
    u32 mode, uid, gid;
    i64 atime_sec, atime_nsec, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec;
} OsalKstat;
typedef struct OsalTimespec { i64 sec; i64 nsec; } OsalTimespec;

/* ---- 内存/uaccess ---- */
int  osal_copy_in(u64 guest_ptr, void *dst, u64 len);    /* 失败 -EFAULT */
int  osal_copy_out(u64 guest_ptr, const void *src, u64 len);
int  osal_range_ok(u64 guest_ptr, u64 len);

/* ---- 时钟 / 调度 ---- */
i64  osal_clock_ns(u32 clock_id);                        /* 0=REALTIME,1=MONOTONIC */
void osal_sleep_ns(u64 ns);
void osal_yield(void);

/* ---- 任务/进程（guest profile 可只实现 spawn/wait/exit） ---- */
u64  osal_self_pid(void);
u64  osal_self_tid(void);
i64  osal_spawn(const char *path, char *const argv[], OsalHandle fds[3]);
i64  osal_wait(OsalHandle h, u32 *status);
void osal_exit(i32 code) __attribute__((noreturn));

/* ---- 文件 ---- */
OsalHandle osal_fs_open(i32 dirfd, const char *path, u32 flags, u32 mode);
i64  osal_fs_read(OsalHandle h, void *buf, u64 len);
i64  osal_fs_write(OsalHandle h, const void *buf, u64 len);
i64  osal_fs_seek(OsalHandle h, i64 off, u32 whence, u64 *out_pos);
i64  osal_fs_fstat(OsalHandle h, OsalKstat *st);
i64  osal_fs_getcwd(char *buf, u64 cap);
i64  osal_fs_readdir(OsalHandle h, u64 idx, char *name, u64 cap, u32 *type);
void osal_fs_close(OsalHandle h);

/* ---- 终端 ---- */
i64  osal_tty_getattr(OsalHandle h, u8 termios[60]);
i64  osal_tty_setattr(OsalHandle h, const u8 termios[60]);
i64  osal_tty_winsize(OsalHandle h, u16 *rows, u16 *cols);

/* ---- 网络 ---- */
OsalHandle osal_sock_open(i32 domain, i32 type, i32 proto);
i64  osal_sock_connect(OsalHandle h, const u8 *addr, u32 len);
i64  osal_sock_send(OsalHandle h, const void *buf, u64 len, u32 flags);
i64  osal_sock_recv(OsalHandle h, void *buf, u64 len, u32 flags);
i64  osal_sock_sendto(OsalHandle h, const void *buf, u64 len, u32 flags, const u8 *addr, u32 alen);
i64  osal_sock_recvfrom(OsalHandle h, void *buf, u64 len, u32 flags, u8 *addr, u32 *alen);
i64  osal_sock_getsockopt(OsalHandle h, i32 level, i32 name, void *val, u32 *len);
void osal_sock_close(OsalHandle h);

/* ---- poll / 等待 ---- */
u16  osal_poll_one(OsalHandle h, u16 events);
i32  osal_wait_until(u64 deadline_ns); /* 0=超时 1=就绪 2=被信号打断 */

/* ---- 信号 / 熵 / 缓存 / 模块 ---- */
int  osal_sig_deliver(i32 sig);        /* 可选：guest profile 可返回 -ENOSYS */
u64  osal_sig_mask(void); void osal_sig_set_mask(u64 mask);
int  osal_random(void *buf, u64 len);
void osal_icache_flush(u64 va, u64 len);
/* 可选（wasm 用）：osal_module_load/start/step/exit */

/* ---- 能力查询（caps.h 的第一个运行期消费者） ---- */
u32  osal_caps(void);   /* bit0 进程 bit1 抢占 bit2 mmap bit3 socket bit4 真 FS */
```

说明：
- 签名统一用 `u32/u64/i64`，不按值传结构体（沿用 `include/c6os/port.h` 的
  跨边界规则）；C 与 c6 都能声明。
- `osal_*` 返回 0 或 `-errno`；`lx/` 负责把它变成 Linux 的返回/写回语义。
- **实现形态**：x64 侧用普通函数直接实现；c6 侧由于"结构体内函数指针不能
  静态初始化、不能可靠判空、不能经 const 结构体指针调用"的既有约束
  （`docs/vfs-net-design.md:489-505`），用一张**编译期填满**的 dispatch 表
  实现，禁止 NULL 槽，不用运行期判空。
- **后端不是 kernel IPC**：x64 的 Linux ABI 镜像只链 `port_*` + 可选
  `vfs/heap`（`C6OS_VFS=1`）与 `sal`（NET），`kernel/task.c6`、mutex/sem/queue
  **不在镜像里**（`Makefile:1127-1147`）。所以 `osal_task` 在 full profile 由
  `lx/` 自带调度器实现，guest profile 由宿主/port 实现，不能假设内核任务可用。
- `lx_host.h` 的实现分三份：`port/x86_64` + `LOS_Fs*`/SAL（full）、
  `port/wasm` 的 `c6_wasm_*` 包装（guest）、将来 MCU 的 port 驱动。
- JS 宿主**不实现该头**；它实现 `hosted` profile 的等价函数，并与生成的
  表/用例对齐。

### 3.5 谁负责什么（避免"抽了但没人能用"）

| 能力 | x64 full | wasm-c6 guest | wasm-JS hosted |
|---|---|---|---|
| 帧/入口 | `abi/x86_64-linux` + `port/x86_64/user_entry.S` | 无帧（i64 形参） | 无帧（import） |
| 号表 | x86-64 表 | x86-64 兼容表（uya-agent） | asm-generic 表 |
| fd/对象表 | `lx/` 共享实现 | `lx/` 共享实现 | 自实现（共享用例） |
| fork/exec/wait | `lx/` full 语义 | `osal_spawn/osal_wait`（可选） | Asyncify（自实现） |
| 信号 | 帧级投递 | `osal_sig_deliver`（可选） | 自实现 |
| FS | kernel VFS + LOS_Fs | `c6_wasm_fs_*` | `vfs.mjs` |
| NET | SAL | `c6_wasm_socket_*` | loopback/relay |
| stat 布局 | 144B | 144B（当前）/104B（规范建议 asm-generic） | 104B |
| termios | 60B（x64 当前实现是 44B 写法，需在 P2 修正） | 60B | 60B |

`stat` 与 `termios` 的两处"当前不一致"是 P1/P2 必须先定调的：
- `stat`：`c6os-guest-abi-spec.md` 建议 guest 用 asm-generic 128B/104B，
  但路径 A 现在是 144B 且 uya-agent 依赖它；**建议 A 保留 144B 兼容
  profile，同时新增 asm-generic profile 给 musl guest，两个 profile 各一张
  布局表**，不要偷偷改。
- `termios`：x64 的 `TCGETS` 把 `VMIN` 写在 `t[32]`，而 glibc 布局的
  `VMIN` 在 `t[23]`（60B 布局）；wasm 侧用 23/22。P2 要把"60B 布局 +
  默认值"单一来源化，并用一个 `tcgetattr` 对照测试锁住字节。

### 3.6 语言与构建边界（可行性实测）

- `c6c` 支持 `-x c` + `--emit-ctu`（per-TU 真 C ABI）与 `--emit-llvm`；
  本机实测：把一段纯 C（含函数指针结构体、u32/u64、循环）交给
  `c6c --emit-ctu -x c` 能正常产出 C99（`RC=0`）。因此 **共享代码应写在
  C 交集**（`-std=c99`，不用 c6 特有语法），两端各自编译：
  - x64：gcc 直接编（或 c6c→C 再用 gcc；**必须用 `--emit-ctu`**）；
  - wasm：c6c `--emit-llvm --target=wasm32` → clang 链 `.ll` → `.wasm`。
- **本机工具链警告（§5.2 基线阻塞的根因）**：
  - `/home/winger/.local/bin/c6c` 0.6.7 的 `--target` 只认 x86-64/aarch64，
    **不认 `wasm32-unknown-unknown`**；仓库文档
    （`docs/wasm-backend-design.md:103`）说 `/home/winger/c6/tcc/c6` 支持，
    但该路径当前是指向同一个 0.6.7 的符号链接。
  - 同一版本 c6c 的 `--emit-llvm` 会把 C 符号改写成 `c6_*`（x64 侧因此
    出现 `undefined reference to c6_port_puts` 等），所以 x64 构建必须走
    `--emit-ctu`；共享 checkout 里已有一份**未提交**的 Makefile 切换改动，
    但本 worktree 还没有。
  - P5 的本地验收前必须先解决工具链版本（或走 `--emit-ctu` + clang 直编
    C99 的备用路径）。
- JS 宿主不解析 C 头：UAPI 必须**生成**（从一张 TSV/JSON 生成 C 头、c6 头、
  JS 常量），而不是让 JS 手抄。

---

## 4. 施工阶段（每步可编、可验收、默认零行为变化）

> 原则：先"表/契约"，再"fd 表"，再"syscall 框架"，最后才搬 `linux/` 全量。
> A1（去架构化）是 P3 的一部分，不是第一步。
> **前置 B0（基线修复，独立于重构 diff）**：① `--emit-ctu` 落地；
> ② `Makefile:1167-1179` 的 `user` 对象表补 `ptrace.o`；③ 带
> `--target=wasm32-unknown-unknown` 的 c6c。验收见 §5.2；B0 绿之前不开始 P1。

| 阶段 | 内容 | 验收（命令 + 期望） | 风险 |
|---|---|---|---|
| **P0** 裁决与文档 | 裁决 wasm 正统（§3.1）；修订 `linux-abi.md` 的假事实（"已拆 lx/"）；修订 portable 稿的过期行号与不存在的 `check-linuxabi-l1`；把本文件纳入 docs；记录 §5.2 基线日志 | `git diff --stat` 只含 docs；`grep -rn "现已把" docs/linux-abi.md` 为空 | 低 |
| **P1** UAPI 单源 | `abi/uapi/`：号表（x86-64 / asm-generic / agent-x86nr 三张）、errno、布局表（stat/termios/timespec/pollfd/sockaddr）；生成 C/c6 头与 JS 常量；新增 `check-abi-uapi`（三处消费者 + 生成物与权威表一致）与 `check-abi-layout`（C `sizeof/offsetof` 与 JS 常量对齐，含 c6/C 共享结构断言） | `make check-abi-uapi` → `PASS: abi uapi`；`make check-abi-layout` → `PASS: abi layout`；`check-wasm-core` / `check-linuxabi-l2` 输出与改前逐字一致 | 低（纯表） |
| **P2** fd/对象表 | 把 `linux/fdt.c`（202 行）抽成 `lx/lx_fdtab.c`：**统一的是"打开文件描述"**（ops/priv/pos/flags/refs），**fd 号的所有权留在 `lx/` 每进程表**（承载 CLONE_FILES/fork/SCM_RIGHTS）；kernel VFS 的全局 `OsFile` 槽表降级为某个 ops 实现的后端状态；`OsFileOps` 去掉 `Lx*` 前缀；新增 `tests/linux/t_fdtab.c` 锁 dup/dup2/dup3/fcntl 语义。x64 现有 `dup` 复制 pos 的偏差先登记为已知 bug，是否顺手修由独立任务裁决（会改变行为，不能混进零变化重构） | `check-linuxabi-l3`（fs）、`l4`（dyn）、新 `t_fdtab` 全绿；`linux/` 行为零变化 | 中（fd 语义分支多） |
| **P3** syscall 框架去架构 | `lx_syscall_do(LxRegs*)` → `lx_syscall(u64 nr, const u64 a[6], lx_frame*)`；x64 薄适配器只做参数/返回；先搬 A 类 15 个 + 无后端 syscall（getpid/uname/capget/sched_yield…），进程/COW/ELF 留在 `linux/` 后续 | `make check-linuxabi`（L1）+ `check-linuxabi-l2..l8`、`m13`、`check-alpine` 输出逐字一致 | 中高（21k 行，需逐文件） |
| **P4** `lx_host` + x64 后端 | 新建 `include/c6os/lx_host.h`；x64 用 `LOS_Fs*`/SAL/`port_*` 实现 fs/net/tty/time/task 组；`lx/` 不再直接调 `port_*`（用 `osal_*`） | x64 全部验收不变；头文件能被 gcc 与 `c6c --emit-ctu -x c` 同时接受 | 中 |
| **P5** wasm-c6 接入 | `abi/wasm-linux` 用 P1 表 + P2 fd 表 + P3 `lx/` 的 A/B 子集；`lx_host` 用 `c6_wasm_*` 实现；保留 x86-64 号 profile 给 uya-agent，新增 asm-generic profile | `check-wasm-core`、`check-wasm-load`、`node tools/wasm-linux/run-c6os-hello.mjs` 输出不变；uya-agent `hi` 回归 | 高（工具链 + 2 MiB） |
| **P6** 一致性与门禁 | `check-layering`（`lx/` 禁 x86 字样）、`check-abi-uapi`、`check-abi-conformance`（同一份 golden C 分别编成 x64 静态 ELF 与 wasm32，比对输出）；负测试：profile/能力不匹配 → 解析期错误 | 三条新 target 全绿；负测试按预期失败；文档表格同步 | 中 |

### 4.1 如果只想先做一个小试点

推荐 **P1 + P2**：

- P1 不动任何逻辑，只把已经漂移的表收敛，收益立竿见影（号表/布局/errno
  三处手抄变一处生成，`send/recv` 这类错误会被门禁拦住）。
- P2 的 `linux/fdt.c` 不碰寄存器、不碰页表，后端依赖只有两个函数指针，
  是"能真正抽出来、wasm 也能复用"的第一块语义代码。
- 验收可以只用现有命令（`check-linuxabi-l2/l3/l4`、`check-wasm-core`）做
  "改动前后逐字一致"，不需要新硬件。

---

## 5. 验收矩阵与基线

### 5.1 现有命令

| 路径 | 命令 | 判定 |
|---|---|---|
| x64 L1（ring3） | `make check-linuxabi` | `PASS: linux-abi L1（ring3 + int 0x80）` |
| x64 静态 ELF | `make check-linuxabi-l2` | `PASS: linux-abi L2（未修改的 Linux 静态 ELF 在 ring3 跑通）` |
| x64 动态/信号/线程/抢占 | `make check-linuxabi-l3/l4/l5/l6/l7/l8` | 各自 `PASS:` 行；以改动前日志为基线 |
| x64 FS 全量 | `make check-linuxabi-m13`、`make check-alpine` | 现有 `PASS:` 行 |
| wasm-c6 核心 | `make check-wasm-core` | 走 `build/wasm-core/c6os.wasm` + `tools/wasm-run/run-wasm-core.js` |
| wasm-c6 动态装载 | `make check-wasm-load` | `PASS: wasm dynamic load` |
| wasm-JS hosted | `node tools/wasm-linux/check-hello.mjs`、`check-fs.mjs`、`check-pty.mjs`、`check-signal.mjs` | 各自 `PASS:` 行（不经 c6os） |
| 跨 ABI 适配器 | `node tools/wasm-linux/run-c6os-hello.mjs` | 输出 `hello wasm32-linux`，且确实经过 `lx_syscall_wasm` |

> 命名订正：`docs/archive/linux-abi-portable.md` 与 `docs/todo.md` 里的
> `check-linuxabi-l1..l8` 中 **l1 目标不存在**；L1 的实际目标是
> `check-linuxabi`（`Makefile:1467`），其余是 l2…l8。

### 5.2 当前基线（2026-12-01 实测，供 P0 留存）

| 路径 | 结果 | 说明 |
|---|---|---|
| wasm-JS hosted | **PASS** | `check-hello/fs/signal/pty/busybox`、`check-image`、`check-relay`、`check-wasm-secrets` 全绿（0–4 s） |
| x64 L2 | **阻塞** | 本 worktree（`de90d4c`）上 `make check-linuxabi-l2` RC=2：c6c 0.6.7 的 `--emit-llvm` 把 C 符号改写成 `c6_*`（`undefined reference to c6_port_puts/lx_exec_entry/...`），镜像越过 0xA0000。共享 checkout 有一份**未提交**的 Makefile `--emit-ctu` 改动；W4 在 `/tmp` 参考树应用后实测 L2 **PASS（33 s）** |
| x64 L1 | **阻塞** | 同上 `--emit-ctu` 参考树里仅剩 `lx_ptrace`、`lx_ptrace_signal_stop` 未定义：`Makefile:1167-1179` 的 `user` 对象表漏了 `ptrace.o`，而 `linux/sig.c:506` 无条件引用（W4 记录，本 worktree 未复跑 L1） |
| wasm-c6 | **阻塞** | `make check-wasm-core` RC=2（0 s）：`c6c: error: 不认识的 --target=wasm32-unknown-unknown（只支持 x86-64 默认与 aarch64）`；本机 `c6`/`c6c` 是同一个 0.6.7 二进制 |
| `check-linuxabi-all` | **当前红** | 66 项里仍含 G5 与 `perf-linuxabi-g6`，脚本头自述 G5 为 RED；合并门槛应改用显式子集 |

结论：**OSAL 施工前必须先有一个能绿的基线**。上表三项阻塞（`--emit-ctu`
落地、`user` 对象表补 `ptrace.o`、带 wasm32 的 c6c）属于"基线修复"，
应作为 P0 的独立前置任务，不应混进 P1/P2 的重构 diff。

### 5.3 每个阶段的"零变化"判据

1. 改动前后各存一份目标命令的完整输出（含 `PASS:` 行与退出码）；
2. `git diff` 不触碰该阶段范围外的文件；
3. `C6OS_LINUX_ABI=0`/`C6OS_ABI=none` 时 `make s3` 的 size 不变（现状
   `LINUX_ABI` 默认关闭，见 `Makefile:28-30`）；
4. 新门禁必须能在"故意改错一个号/一个偏移"时失败（负测试）。

---

## 6. 风险与明确不做

**风险**

1. **行为漂移**：x64 21k 行 M 系列验收多且重（qemu/镜像），P3 的机械改写
   必须逐文件小步提交，不能一次搬完。
2. **wasm 两条路径的语义拉扯**：不先裁决 `c6os-guest` vs `hosted`，公共层
   会同时被 x86-64 号与 asm-generic 号、144B 与 104B stat 拉扯；本设计建议
   两 profile 并存、各一张表。
3. **工具链**：本机 c6c 0.6.7 的 `--emit-llvm` 会把 C 符号改写成 `c6_*`
   （x64 侧 L2 因此链接失败），且 `--target` 不认 wasm32-unknown-unknown；
   P5 的验收可能要在 CI/另一台机器上做，或先修 c6c / 落地 `--emit-ctu`。
   不要把"本地跑不了"写成"设计不可行"。
4. **2 MiB 线性内存 / 跨内存拷贝**：wasm-c6 的 `osal_copy_in/out` 只能是
   scratch 拷贝；共享 `lx/` 时必须假设指针是 32 位 guest 地址，不能把 x64
   的 `void*` 直接搬过去。
5. **进程模型**：full profile 的 fork/COW/signal 是 `linux/` 里最复杂的
   部分（proc.c 5.5k 行、sig.c 0.7k、vma.c 0.9k）；不要为了"共享"把它
   压进 guest profile，guest 只做 `osal_spawn/osal_wait` 子集。
6. **JS 侧不可共享代码**：只能共享生成的表与 golden 用例；任何"让 JS 复用
   C 头"的方案都不成立。
7. **历史假事实（本次 P0 已修正）**：`docs/linux-abi.md` 原写"现已把
   `linux/` 拆成 `lx/`"，git 考古（`4a1318f` 只改 docs；`git log --all --
   'lx/*'` 为空）证明从未施工；现已改为"目标、尚未施工"。
8. **基线不可复现（当前最硬的风险）**：本 worktree 上 x64 L2 因 c6c
   `--emit-llvm` 符号改写而链接失败，wasm-c6 因 c6c 无 wasm32 target 直接
   失败（§5.2）。在这两个阻塞修好之前，任何"零行为变化"重构都无法验收；
   基线修复应作为 P0 的独立前置任务。
9. **命名冲突**：kernel 已占用 `os_*` 前缀（`os_task_*`/`os_vfs_*`/
   `os_display_*`/`os_panel_*`），OSAL 服务面必须用 `osal_*`；
   `OsFileOps` 现名带 `Lx*`，P2 要做一次"只改名、不改语义"的中性化，
   避免出现第四套名字。
10. **c6/C 共享结构没有断言**：`OsMount` 等跨 TU 结构目前靠运气
    （`architecture.md:98-108` 已警告 LP64 vs ILP32）；P1 的
    `check-abi-layout` 必须先做，否则共享 `OsalKstat` 在 wasm32 上会错位。
11. **c6 函数指针约束**：结构体内函数指针不能静态初始化、不能可靠判空、
    不能经 const 结构体指针调用（`docs/vfs-net-design.md:489-505`）；
    OSAL 的 dispatch 表必须编译期填满、不设 NULL 槽，不要照抄 x64 的
    `if (ops->read)` 写法。

**明确不做**

- 同一镜像多 ABI 共存（x86-64 + wasm 同时在线）；
- 在 c6os 里塞 wasm 解释器/JIT 来复用 hosted 路径；
- 把 `linux/` 的进程/COW/信号/设备实现搬进 guest profile；
- 为 JS 宿主造 C 头解析器；
- 承诺"一份代码三处运行"；正确目标是"一套表 + 一套用例 + 一套语义核心"。

---

## 7. 对既有文档的修订清单（P0）

> 本次已执行：1、4（纯事实订正，已随本文件提交）。其余是设计变更，等 §8
> 裁决后再动，避免文档先于决策。

1. ✅ `docs/linux-abi.md`：把"现已把 `linux/` 拆成 …`lx/`"改为
   "目标、**代码未施工**"（原 `:389-392`）。
2. ⏳ `docs/archive/linux-abi-portable.md:48-64`：分层图补 `lx_host`/`osal_*` 后端面；
   `:74-99` 补"无帧 profile"（wasm 没有 `LxFrame`）。
3. ⏳ `docs/archive/linux-abi-portable.md:231-266`：门禁增加第三档 `profile`，不能再用
   `caps & MMU` 一刀切（wasm 是既有反例）。
4. ✅ `docs/archive/linux-abi-portable.md` 施工清单行号已过期
   （`LxRegs` 在 `linux_abi.h:408-424`、`LxFrame` 在 `linux_proc.h:105-108`、
   `fill_stat` 在 `fs.c:1190`、`"x86_64"` 在 `elf64.c:373`、布局常量在
   `config.h:83-95`）；`l1` 目标不存在，已统一写成 `make check-linuxabi`
   （L1）+ `check-linuxabi-l2..l8`。
5. ⏳ `docs/archive/c6os-guest-abi-spec.md:34-41`：补 hosted profile 与"路径 A 是内建
   guest、路径 B 是 hosted"的裁决；`§5` 的 host_ops 与本设计 §3.4 合并为
   一份（避免第三份契约）。
6. ⏳ `docs/wasm-linux-generic-design.md:45-62`：明确"两套入口共享内核"的边界：
   c6os 内建 guest 走 `lx/`+`lx_host`；JS hosted 只共享表/用例，不再声称
   "避免两套 VFS/网络"。

---

## 8. 待用户裁决的三件事

1. **wasm 正统**：确认"路径 A（c6 内建 guest）为 c6os 的 wasm ABI，路径 B
   （JS hosted）保留为工具链/参考实现"？
2. **号表策略**：确认"每 ABI 一张 sysent 表，不做共享表 + 号翻译"？
   uya-agent 的 x86-64 号 profile 保留不动（兼容），新增 asm-generic profile
   给 musl guest？
3. **起步范围**：先做 P1（UAPI 单源）+ P2（fd 表）试点，还是直接立 A1
   （`lx/` 全量）大目标？前者 1–2 周可验收且低风险，后者是数周级重构。
