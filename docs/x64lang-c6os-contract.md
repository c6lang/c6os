# x64lang → c6os 契约（linux.syscall / c6os-linux-abi v0）

**状态：接口契约（含当前实现差距）。** 本文固定 x64lang 提升产物与 c6os wasm
后端之间的唯一连接面：`linux.syscall(nr:i64, a1..a6:i64) -> i64`，x86_64 Linux
号、x64 参数顺序、`-errno` 返回、x64 内核 syscall 缓冲布局。§1–§10 是规范；
§7.2 和 §12 记录已提交的 M2 实现已经走到哪、哪些还没达标。

- 规范：`docs/c6os-linux-abi.md`。
- 设计背景：`docs/archive/x64lang-c6os-integration.md`（草案 v2，已被本文取代）。
- 号/结构唯一来源：`include/c6os-linux-abi/c6os_linux_abi.h`；native 别名在
  `include/c6os/linux_abi.h`；wasm 导入声明在
  `include/c6os-linux-abi/c6os_linux_abi_call.h`。
- x64lang 是独立仓库（`/media/winger/_dde_data/x64lang`）。本文只描述它必须
  满足的接口，不修改它，也不引用它的行号。

## 0. 三个角色与边界

```text
x86_64 Linux ELF
   │ x64lang 提升（guest 内存保持 x64 布局）
   ▼
wasm32 模块（只导入 linux.syscall）
   │ 指针 = x64_addr()/x64_check_range() 之后的 guest 线性内存偏移
   ▼
宿主桥（JS；按号跨线性内存拷贝）
   │ 指针 = c6os 线性内存里的 scratch 偏移
   ▼
c6os.wasm（导出 linux_syscall；只认自己的线性内存）
```

三个角色职责固定：

1. **x64lang 运行时**：拥有 guest 地址模型。所有 guest 指针先经 `x64_addr()`
   变成 guest 线性内存偏移；整段缓冲先经 `x64_check_range()`；坏地址是 guest
   trap，不是 `-EFAULT`。
2. **宿主桥**：只做两个线性内存之间的字节搬运，不做 x64 地址翻译（不加
   image base、不走页表、不解释段基址）。它按号拷入、按出参拷回，并在
   `exit/exit_group` 时展开 guest 栈。
3. **c6os.wasm**：只实现 c6os-linux-abi。它看到的指针是 **c6os 自己的**
   线性内存偏移（bridge 已把 guest 字节搬到 scratch）；它不接触 guest 内存，
   也不接触 x64 虚拟地址。

`docs/c6os-linux-abi.md` 的“同号、同参数顺序、同返回、同结构”在这里体现为：
x64lang 负责布局，宿主桥负责搬运，c6os 负责语义。

## 1. 入口契约

### 1.1 签名与绑定

```text
linux.syscall(nr: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64, a6: i64) -> i64
```

- wasm 导入：module `linux`，name `syscall`，函数类型 `(i64×7) -> i64`。
- guest 只允许导入这一条函数；`linux.get_thread_area` 是独立 loader/TLS 扩展，
  不属于本 syscall ABI，也不属于 M3/M4 门禁的导入面。
- c6os 侧导出名固定为 `linux_syscall`，类型 `(i64×7) -> i64`。宿主桥把它绑定
  成 guest 的 `linux.syscall`。**不得**把 legacy `lx_syscall_wasm` 直接当作新入口
  绑定（号表/结构语义不同；见 §8）。
- 另一个 c6os 导出 `linux_exit_code() -> i64`：最近一次 `exit/exit_group` 记下的
  低 8 位退出码。内核只记账；宿主的 `linux.syscall` 闭包在 `nr=60/231` 时抛
  `GuestExit(linux_exit_code())` 展开 guest 栈（§1.4）。
- **实现状态**：`linux_syscall` 已是 `i64×7`（M2b 提交 `0610d45`）；直接门禁
  以 `kernel.exports.linux_syscall.length === 7` 为硬断言
  （`linux_syscall_arity=7`，48 checks）。M2 `cba66eb` 的 6 参数版本只存在于
  历史，不要以它为准。
- `linux_syscall` 会在内核可能停在 `c6_wasm_module_step` 宿主 import 内时被
  重入调用（与 legacy `lx_syscall_wasm` 相同）。它必须只使用模块全局的
  fd/对象/终端状态，不依赖“当前内核栈一定在顶层”。

### 1.2 nr

- `nr` 的低 32 位是 x86_64 Linux 系统调用号。
- `nr` 高位（bit 32..63）非 0 → `-EINVAL`（22）。负数 `nr` 也落在这条规则，
  返回 `-EINVAL`，不是 `-ENOSYS`。
- 低 32 位合法但不在本契约支持集（§7）→ `-ENOSYS`（38）。
- 不做号替换：`open` 不冒充 `openat`，legacy 44/45 不冒充 x64 44/45。

### 1.3 返回

- 成功：`>= 0`（字节数、fd、guest 偏移、0 等）。
- 失败：`-errno`，范围 `-1..-4095`；错误码数值就是 x64 Linux errno。
- `-ENOSYS` 只表示“未收录/未实现”；调用在支持集内但对象/模式不支持时用
  `-EOPNOTSUPP`（95），两者不混用。
- 没有第二返回值；64 位值不拆 high/low。

### 1.4 exit / exit_group

- `exit(60)`、`exit_group(231)` 的 `a1` 是状态；内核只记 `a1 & 0xff`。
- 内核不调用 `c6_wasm_exit`，也不调用 `wasm_task_exit`；它把状态写入
  `g_linux_exit_code`，返回 0。**这个 0 不是给 guest 的返回值**。
- 宿主桥的 `linux.syscall` 闭包看到 `nr=60/231` 时，先调用内核（让它记账），
  再用 `linux_exit_code()` 读状态，抛 `GuestExit(status)`。这里的“sentinel”
  指桥的 JS 异常，不是内核返回值；0 不能交回 guest。
- 这个异常必须在 **guest 入口边界**被捕获：
  - 独立 harness：`guest.exports._start()` 外层；
  - c6os 动态装载：宿主实现的 `c6_wasm_module_step` import 内、调用
    `entry()` 的外层。
  捕获后宿主再做模块生命周期记账（如 `c6os_module_exit(id, status)`）。
  **不得**让 `GuestExit` 穿过内核 wasm 栈：内核只记账，不抛异常。
- 如果宿主没接住，x64lang 变体的 `guest_exit` 在导入返回后会
  `__builtin_trap()`；guest 以 wasm trap 结束，这是有意的“宿主没接住”报错。
- `execve` 成功不返回，属于同一“不返回”类；v0 不实现 `execve`，见 §7。

### 1.5 宿主桥的边界检查

- 桥在调用 `linux_syscall` 前必须按 §3 的表把该号的指针参数搬到 scratch，
  把参数改写成 scratch 偏移。
- 桥不得把未翻译的 guest 指针直接传给内核：内核会用 `range_ok()` 把它当
  自己的偏移解引用，越界才是 `-EFAULT`，界内就是内存破坏。
- 桥对“内核支持但桥不会搬”的号返回 `-ENOSYS`（安全失败）；对“桥会搬但内核
  未实现”的号，内核返回 `-ENOSYS`。两边的号表必须同步（§7、§10）。

## 2. 指针语义

### 2.1 两段地址，不是一段

| 边界 | 值是什么 | 谁翻译 |
|---|---|---|
| guest x86_64 VA → guest wasm 偏移 | `x64_addr(addr,width)` 的结果，32 位零扩展 | x64lang 运行时 |
| guest wasm 偏移 → c6os scratch 偏移 | 宿主桥按号 `copyIn/copyOut` 后的内核偏移 | 宿主桥 |
| c6os 内核解引用 | 只能是 c6os 线性内存偏移 | c6os（`range_ok`） |

`linux.syscall` 的导入边界上，指针参数是 **guest 线性内存偏移**，不是 x64 VA。
宿主桥只按这个偏移读写 guest 的 `memory`；它不做 `image_base + offset`、段基址、
页表或任何 x64 地址翻译。c6os 侧永远看不到 x64 VA。

### 2.2 指针规则

1. 指针参数以 i64 传递；高 32 位非 0 → `-EFAULT`（14）。合法值是
   `0..guest_memory_size` 的 32 位偏移。
2. 指针 + 长度必须整体落在 guest 线性内存内；越界 → `-EFAULT`。
3. `count == 0` 的 `read/write` 不翻译、不拷贝、不要求指针有效，返回 0
   （Linux 允许任意指针配 0 长度）。
4. NUL 结尾字符串（路径）：桥在 guest 内存里找 NUL，最多 4096 字节；找不到 →
   `-EFAULT`。路径长度包含结尾 NUL；内核拿到的 `pathlen` 不含 NUL。
5. 出参缓冲：桥在调用前把 scratch 清零；只有该调用成功（或该调用按 Linux
   语义会写部分结果）才拷回。这样内核不会把未初始化的内核字节泄漏给 guest。
6. 入参缓冲：桥先拷入再调用；内核不写它。
7. `inout`：先拷入，成功后再拷回；`recvfrom` 的 `addrlen`、`getsockname` 的
   `addrlen`、`getsockopt` 的 `optlen` 都是 32 位 `u32` 的 inout。
8. 结构体指针按 §3 的固定字节数整体搬运；不做字段级转换，不做 32/64 位重排。
9. **坏指针的归属**：
   - x64lang guest 代码访问坏地址 → `x64_addr()` trap（`__x64_bad_addr`，
     guest 退出状态 134），不是 `-EFAULT`；
   - 直接调用 `linux.syscall` 的合成 guest，或内核侧校验失败 → `-EFAULT`；
   - 桥拷贝前的 guest 范围检查失败 → `-EFAULT`（这是桥对 guest 的保护，
     不是 c6os 的地址翻译）。

### 2.3 跨内存拷贝与容量

c6os wasm 内核的线性内存是 **2 MiB**（`WASM_MEM_LIMIT = 0x200000`）。scratch
区由宿主桥决定：

- M3 harness：`0x180000..0x200000`（512 KiB），见
  `tools/wasm-linux-abi/run-x64lang-guest.mjs`；
- 浏览器宿主：`0x180000`（A，32 KiB）、`0x188000`（B，16 KiB）、
  `0x18c000`（C，16 KiB）等窗口，见 `web/host-worker.js` 的 `C6` 常量。

因此：

- 单次调用可安全假设的公共上限是 **16 KiB**；M3 harness 可以更大，但 guest
  不能依赖。桥可以返回短读/短写；guest libc 按 POSIX 循环。
- `read` 在浏览器桥另有 `0x7000`（28 KiB）上限；实现新桥时不要超过目标窗口。
- 大文件 I/O、`getdents64` 大缓冲、`writev` 总量都必须分块或短返回。
- 所有 scratch 偏移必须 `< WASM_MEM_LIMIT`；不要用 2 MiB 以上的地址做新桥。
- v0 不做 guest 与内核共享线性内存（`--import-memory`）；共享内存是后置优化。

## 3. 参数与结构契约

### 3.1 v0 首批调用参数表

“指针参数”用 1-based 下标；`a1` 是第一个参数。方向：`in` = guest → 内核，
`out` = 内核 → guest，`inout` = 双向。`L` 表示 legacy `wasm_syscall.c6` 已有
等价分支（但可能用 legacy 号/结构）；`N` 表示新入口需要实现（**目标**，不等于
当前已实现；当前状态见 §7.2）；`本地` 表示 x64lang 本地实现，不进入 c6os。

| nr | syscall | 指针参数（下标/方向/字节） | 新入口目标 | legacy |
|---:|---|---|---|---|
| 0 | read | a2 buf out，长度 a3 | N | L |
| 1 | write | a2 buf in，长度 a3 | N | L |
| 3 | close | 无 | N | L |
| 5 | fstat | a2 stat out 144 | N | L |
| 7 | poll | a1 pollfd inout 8×n；a2 nfds；a3 timeout ms | N（当前转发 legacy） | L（内核丢弃 a2；宿主仅 fd0 可能等待） |
| 8 | lseek | 无 | N | L |
| 9 | mmap | 无（返回 guest 偏移） | 本地 | 内核堆语义，不可转发 |
| 11 | munmap | 无 | 本地 | 不转发 |
| 12 | brk | 无 | 本地 | 内核堆，不可转发 |
| 13 | rt_sigaction | a2 act in 32；a3 old out 32；a4 sigsetsize=8 | N（当前 -ENOSYS） | L（no-op） |
| 14 | rt_sigprocmask | a2 set in 8；a3 old out 8；a4 sigsetsize=8 | N（当前 -ENOSYS） | L（no-op） |
| 16 | ioctl | a3 arg；TCGETS out 36、TCSETS in 36、TIOCGWINSZ out 8、TIOCSWINSZ in 8 | N（当前 60，待改 36） | L（60 字节） |
| 19 | readv | a2 iovec 数组 in 16×n；每项 `iov_base` out | N | 无 |
| 20 | writev | a2 iovec 数组 in 16×n；每项 `iov_base` in | 本地/待 | 无 |
| 32 | dup | 无 | N | L |
| 33 | dup2 | 无 | N | L |
| 35 | nanosleep | a1 req in 16；a2 rem out 16（可 NULL） | N | L |
| 39 | getpid | 无 | N | L |
| 41 | socket | 无 | 待（当前 -ENOSYS） | L |
| 42 | connect | a2 sockaddr in（a3 字节；sockaddr_in 16） | 待（当前 -ENOSYS） | L |
| 44 | sendto | a2 buf in（a3）；a5 sockaddr in 16；a6 addrlen | 待（当前 -ENOSYS） | L（legacy 46） |
| 45 | recvfrom | a2 buf out（a3）；a5 sockaddr out 16；a6 addrlen inout u32 | 待（当前 -ENOSYS） | L（legacy 47） |
| 46 | sendmsg | a2 msghdr inout 56；嵌套 iovec；无 ancillary | 待（当前 -ENOSYS） | 无 |
| 47 | recvmsg | a2 msghdr inout 56；嵌套 iovec；无 ancillary | 待（当前 -ENOSYS） | 无 |
| 48 | shutdown | 无 | 待（当前 -ENOSYS） | 无 |
| 49 | bind | a2 sockaddr in 16 | 待（当前 -ENOSYS） | 无 |
| 51 | getsockname | a2 sockaddr out 16；a3 addrlen inout u32 | 待（当前 -ENOSYS） | 无 |
| 52 | getpeername | 同 getsockname | 待（当前 -ENOSYS） | 无 |
| 54 | setsockopt | a4 optval in（a5）；a5 optlen | Y（TCP_NODELAY/SO_KEEPALIVE/SO_RCVTIMEO/SO_SNDTIMEO） | 无 |
| 55 | getsockopt | a4 optval out；a5 optlen inout u32 | 待（当前 -ENOSYS） | L |
| 60 | exit | 无；不返回（桥抛异常） | N（当前记账返回 0） | L（task exit，返回 0） |
| 62 | kill | 无 | N | 无 |
| 63 | uname | a1 out 390 | N | 无 |
| 72 | fcntl | a3 在 v0 只支持 int 命令，无指针 | N | L |
| 73 | flock | 无 | N | 无 |
| 74 | fsync | 无 | N | 无 |
| 75 | fdatasync | 无 | N | 无 |
| 76 | truncate | a1 path in NUL | N | 无 |
| 77 | ftruncate | 无 | N | 无 |
| 79 | getcwd | a1 buf out（a2 size）；返回含结尾 NUL 的长度 | N（当前已含 NUL） | L（当前不含 NUL） |
| 80 | chdir | a1 path in NUL | N | 无 |
| 96 | gettimeofday | a1 timeval out 16；a2 timezone out 8（可 NULL） | N | L |
| 99 | sysinfo | a1 out 112 | N | 无 |
| 102/104/107/108/110 | getuid/getgid/geteuid/getegid/getppid | 无 | N | 无 |
| 158 | arch_prctl | a2 视 code 而定 | 本地 | 不转发（per-context FS/GS） |
| 186 | gettid | 无 | N | L |
| 200/234 | tkill/tgkill | 无 | N | 无 |
| 217 | getdents64 | a2 buf out（a3 count）；linux_dirent64 变长 | N | 无 |
| 218 | set_tid_address | a1 tidptr in（不写） | N | 无 |
| 228 | clock_gettime | a2 timespec out 16 | N（当前转发） | L（16 字节缓冲） |
| 231 | exit_group | 无；不返回（桥抛异常） | N（当前记账返回 0） | 桥本地 |
| 257 | openat | a2 path in NUL（≤4096）；a4 mode | N | L |
| 258 | mkdirat | a2 path in | N | 无 |
| 260 | fchownat | a2 path in | N | 无 |
| 262 | newfstatat | a2 path in；a3 stat out 144；a4 flags | N | 无 |
| 263 | unlinkat | a2 path in | N | 无 |
| 264 | renameat | a2 oldpath in；a4 newpath in | N | 无 |
| 266 | symlinkat | a1 target in；a3 linkpath in | N | 无 |
| 267 | readlinkat | a2 path in；a3 buf out（a4 size）；不追加 NUL | N | 无 |
| 268 | fchmodat | a2 path in | N | 无 |
| 269 | faccessat | a2 path in | N | 无 |
| 271 | ppoll | a1 pollfd inout 8×n；a3 timespec in 16（可 NULL）；a4 sigmask in 8（可 NULL）；a5 sigsetsize=8 | N | 无（legacy 只有 poll 7） |
| 273 | set_robust_list | a1 head in（a2 len） | N | 无 |
| 274 | get_robust_list | a2 head out ptr；a3 size out | N | 无 |
| 280 | utimensat | a2 path in；a3 timespec[2] in 32（可 NULL） | N | 无 |
| 292 | dup3 | 无；flags 只允许 0/O_CLOEXEC | N | L |
| 293 | pipe2 | a1 fds out 8（两个 i32） | N | 无 |
| 302 | prlimit64 | a3 new rlimit in 16（可 NULL）；a4 old rlimit out 16（可 NULL） | N | 无 |
| 318 | getrandom | a1 buf out（a2 len） | N | 无 |
| 439 | faccessat2 | a2 path in | N | 无 |

`N` 不等于“M4 必须全部实现”：M3/M4 门禁只要求 §9 的最小集；本表是 v0 的
完整参数契约，新增一个号时按本表补桥的拷贝项，不允许“只转发不翻译”。

**当前 M2 的精确边界见 §7.2**：socket 族（41/42/44/45/46/47/48/49/51/52/54/55）、
`rt_sigaction(13)`、`rt_sigprocmask(14)`、`brk(12)` 现在是**明确 -ENOSYS**（正确
拒绝 legacy 假成功/不同号义），不是“已实现”；`ppoll(271)`、`newfstatat(262)`、
`readv(19)`、`getdents64(217)`、`pipe2(293)` 等也还没实现。

### 3.2 x64 内核 syscall 缓冲布局

下表是 **syscall 缓冲**，即内核在 syscall 入口/出口直接读写的字节布局；不是
libc 的用户态结构。所有多字节字段小端，按 x64 对齐；指针/size_t/long 在缓冲
里都占 8 字节槽（wasm32 C 的 4 字节 `long` 不能直接充当）。

| 结构 | 大小 | 字段/偏移 |
|---|---:|---|
| `struct stat`（fstat/newfstatat） | 144 | `st_dev` u64@0、`st_ino` u64@8、`st_nlink` u64@16、`st_mode` u32@24、`st_uid` u32@28、`st_gid` u32@32、pad u32@36、`st_rdev` u64@40、`st_size` i64@48、`st_blksize` i64@56、`st_blocks` i64@64、`st_atime` i64@72、`st_atime_nsec` u64@80、`st_mtime` i64@88、`st_mtime_nsec` u64@96、`st_ctime` i64@104、`st_ctime_nsec` u64@112、unused[3] i64@120 |
| `struct timespec` | 16 | `tv_sec` i64@0、`tv_nsec` i64@8 |
| `struct timeval` | 16 | `tv_sec` i64@0、`tv_usec` i64@8 |
| `struct timezone` | 8 | `tz_minuteswest` i32@0、`tz_dsttime` i32@4 |
| `struct iovec` | 16 | `iov_base` u64@0（guest 偏移）、`iov_len` u64@8 |
| `struct pollfd` | 8 | `fd` i32@0、`events` i16@4、`revents` i16@6 |
| `struct msghdr` | 56 | `msg_name` u64@0、`msg_namelen` u32@8、pad@12、`msg_iov` u64@16、`msg_iovlen` u64@24、`msg_control` u64@32、`msg_controllen` u64@40、`msg_flags` u32@48、pad@52 |
| `struct sigaction` | 32 | `handler` u64@0、`flags` u64@8、`restorer` u64@16、`mask` u64@24（kernel sigset 8 字节；sigsetsize=8） |
| `struct utsname` | 390 | 6×65 字节：sysname@0、nodename@65、release@130、version@195、machine@260、domainname@325 |
| `struct rlimit` / `rlimit64` | 16 | `rlim_cur` u64@0、`rlim_max` u64@8 |
| `struct sysinfo` | 112 | `uptime`@0、`loads[3]`@8、`totalram`@32、`freeram`@40、`sharedram`@48、`bufferram`@56、`totalswap`@64、`freeswap`@72、`procs`@80、pad@82、pad2@84、`totalhigh`@88、`freehigh`@96、`mem_unit`@104、pad3@108 |
| `struct termios`（TCGETS/TCSETS） | 36 | 4×u32@0/4/8/12、`c_line` u8@16、`c_cc[19]`@17 |
| `struct winsize` | 8 | `ws_row` u16@0、`ws_col` u16@2、`ws_xpixel` u16@4、`ws_ypixel` u16@6 |
| `struct sockaddr_in` | 16 | `sin_family` u16@0（host 序）、`sin_port` u16@2（BE）、`sin_addr` u32@4（BE）、`sin_zero[8]`@8 |
| `struct linux_dirent64` | 变长 | `d_ino` u64@0、`d_off` i64@8、`d_reclen` u16@16、`d_type` u8@18、`d_name`@19；下一条 = 本条起点 + `d_reclen` |

`struct c6os_stat`、`struct c6os_timespec`、`struct c6os_iovec`、
`struct c6os_pollfd`、`struct c6os_msghdr`、`struct c6os_sigaction`、
`struct c6os_utsname`、`struct c6os_rlimit`、`struct c6os_termios`、
`struct c6os_winsize`、`struct c6os_sockaddr_in` 在
`include/c6os-linux-abi/c6os_linux_abi.h` 中固定宽度并有 `_Static_assert`。
wasm 内核实现必须用这些类型（或逐字节写同样的布局），不能用 wasm32 C 的
`struct stat`/`struct termios`。

### 3.3 内核缓冲 vs libc 结构

- `termios`：x64 内核缓冲 36 字节；x64 libc 的 `struct termios` 是 60 字节
  （多 `c_ispeed`/`c_ospeed` 和更大的 `c_cc`）。glibc 在 `tcgetattr/tcsetattr`
  内部转换。
- `sigaction`：x64 内核缓冲 32 字节；x64 libc 的 `struct sigaction` 是 152 字节
  （128 字节 sigset）。glibc 在 `sigaction()` 内部转换；内核 `sigsetsize=8`。
- `stat`：x64 的 `struct stat` 144 字节与内核缓冲同布局；但不要假设其他架构的
  libc 结构也是 144。
- 结论：x64lang 提升的原生二进制自带 libc，其 syscall 包装发出的已经是内核
  缓冲；c6os 必须按本表应答，不能按 libc 结构布局。普通 wasm32 C 的 ILP32
  结构不得直接传入。

### 3.4 嵌套指针

`readv/writev` 的 `iovec` 数组、`sendmsg/recvmsg` 的 `msghdr` 里都有二级指针：

- 第一级（数组/`msghdr`）由桥整段拷入/拷出；
- 第二级（每个 `iov_base`、`msg_name`）也要按同一规则翻译和拷贝，不能把
  guest 偏移留在内核结构里；
- `msg_iovlen`/`iovcnt` 先做上限检查（建议 ≤1024），再乘 16/56 检查溢出；
- 无 ancillary data：`msg_control`/`msg_controllen` 必须为 0/NULL，否则
  `-EOPNOTSUPP` 或 `-EINVAL`，不得假装支持。

v0 的 x64lang 运行时保留 `writev` 本地实现（逐项 `write`）；`readv` 和
`sendmsg/recvmsg` 的转发是后置项。实现时必须按本节处理二级指针。

## 4. c6os 侧落地清单

以下按文件/符号给出最小改动；不要求一次全部完成，但 §9 的门禁必须成立。

1. **新入口**：`abi/wasm-linux/wasm_linux_abi.c6` 新增
   `i64 linux_syscall(i64 nr, i64 a1..a6)` 和 `i64 linux_exit_code(void)`；
   `Makefile` 的 `WASM_SRCS` 加入该文件。当前实现是**独立 TU**，`extern
   wasm_syscall()` 复用 legacy 分发层的 fd/对象/时钟实现，不复制 fd 表。
   - 保留 `lx_forward_nr()`/`lx_reject_nr()` 的界线：只有参数/返回与 x64 规范
     一致的白名单号才转发；`rt_sigaction`/`rt_sigprocmask`/`brk`/socket 族
     明确 `-ENOSYS`，不让 legacy 的假成功泄漏。
   - 入口要保证 fd 表已初始化：转发号由 `wasm_syscall()` 的 `fd_table_init()`
     负责；自定义号（getcwd/exit）若需要 fd/对象状态，也要自己覆盖。
   - `nr` 高位检查；白名单/拒绝表；default `-ENOSYS`。
   - **实现状态**：M2b `0610d45` 已补齐 `i64×7`（nr + 6）；G1 的
     `linux_syscall_arity=7` 是硬断言。
2. **退出记账**：`g_linux_exit_code`；`exit/exit_group` 写 `a1 & 0xff`，返回 0，
   不调用 `wasm_task_exit`/`c6_wasm_exit`；`linux_exit_code()` 返回该值；桥负责
   抛 `GuestExit`（§1.4）。
3. **指针校验**：内核侧所有指针用 `range_ok(ptr,len)` 校验（`WASM_MEM_LIMIT`）；
   指针高 32 位非 0 → `-EFAULT`。不要在内核里做 x64 地址翻译。
4. **结构**：用 `struct c6os_*`（§3.2）。`fstat` 可复用
   `c6_wasm_fs_fstat`/`fill_chr_stat`（144）；`newfstatat` 需要新的 host 调用或
   VFS 路径，不得用 `open+fstat` 冒充目录/符号链接语义。
5. **termios**：新入口用 36 字节的 x64 内核缓冲。legacy 的
   `WASM_TERMIOS_SIZE=60` 和 `g_tty_termios` 保留给 legacy 路径；新增独立的
   36 字节路径/缓冲，不要把 legacy 的 60 改成 36（会破坏 TUI 路径）。
   **当前 M2 的 `ioctl(16)` 仍转发 legacy 的 60 字节，未达标**；先补 36 字节
   路径，再把它算进 M4。
6. **getcwd**：宿主 import 约定为“写 NUL、返回不含 NUL 的长度”；新入口返回
   `n+1`，桥拷回 `n+1` 字节。这样 guest 看到结尾 NUL。legacy 行为不变。
7. **clock_gettime**：一个 16 字节缓冲；`tv_sec@0`、`tv_nsec@8`，小端。
   不支持 `CLOCK_REALTIME`/`CLOCK_MONOTONIC` 之外的 id → `-EINVAL`。
8. **gettimeofday**：16 字节 timeval；`timezone` 8 字节（2×i32），可 NULL。
9. **ppoll**：新号 271（**当前未实现，默认 -ENOSYS**）；`pollfd` 8 字节；不要用
   legacy `poll(7)` 的号。超时在 v0 可以是 best-effort（立即返回或委托宿主），
   但必须写回 `revents`；TUI 的阻塞读走 `read(0)`，不依赖 ppoll 的精确超时。
10. **socket**：**当前 M2 对 41/42/44/45/46/47/48/49/51/52/54/55 明确 -ENOSYS**
    （正确，因为 legacy 的 44/45/46/47 号义不同、且没有跨内存指针拷贝表）。
    实现时新号 44/45 是 `sendto/recvfrom`（legacy 46/47 才是）。可复用
    `c6_wasm_socket_sendto/recvfrom`；`sockaddr_in` 16 字节；`addrlen` inout。
11. **fd 2**：`write(2,...)` 必须能到 stderr。推荐宿主桥在调用内核前记录当前
    write 的 fd，并让 `c6_wasm_write` 的宿主实现按 fd 分流（stdout/stderr）；
    内核仍只调用一个 `c6_wasm_write`。不要新增内核 import，除非所有宿主都同步。
12. **导出/目标**：`Makefile` 的 `WASM_CLANGFLAGS` 增加
    `-Wl,--export=linux_syscall -Wl,--export=linux_exit_code`；保留
    `-Wl,--export=lx_syscall_wasm`。新增 `check-wasm-linux-abi` 目标，串跑
    `tools/wasm-linux-abi/check-linux-syscall.mjs`（直接驱动导出）和
    `tools/wasm-linux-abi/run-x64lang-guest.mjs`（合成 guest）；构建时 pin
    `WASM_C6=/home/winger/.c6os/bin/c6.bak`。
13. **宿主桥**：扩展现有 `tools/wasm-linux-abi/run-x64lang-guest.mjs` 的桥，
    或抽成共享模块供浏览器/CLI 使用。桥的 staging 表与 §3.1 一一对应；
    不认识的号本地 `-ENOSYS`，不转发。当前 canonical 模式的默认分支会原样
    转发无指针号；新增一个带指针的号时，必须同时加 staging case，否则会把
    guest 偏移当内核偏移。只有“参数里没有 guest 指针”的号才允许走默认分支。
14. **测试夹具**：M3 合成 guest 继续只导入 `linux.syscall`，覆盖
    `write/clock_gettime/getcwd/getpid/exit_group` 和边界
    `-EINVAL/-ENOSYS/-EFAULT`；M4 用 x64lang 真 hello；M5 用
    `uya-agent --version`。

## 5. x64lang 侧最小改动

x64lang 是独立仓库；以下按文件/函数描述，不引用行号。目标是新增一个
**构建变体**，默认构建完全不变。

### 5.1 变体开关

- `scripts/build-wasm.sh` 新增 `--linux-abi`，只在 wasm32 link 的 clang 参数里
  加 `-DX64_LINUX_ABI=1`；参考实现见
  `tools/x64lang/linux-abi-variant.patch`。
- `./build.sh` 不变；lifter 不变。
- `--native` 下拒绝该开关；默认构建（无开关）必须仍产出 10 个
  `env.__x64_host_*` 导入。
- 变体产物必须只导入 `linux.syscall`；构建后可用
  `WebAssembly.Module.imports()` 断言。

### 5.2 `wasm/x64_runtime.c`

1. **导入声明**（仅 `__wasm__ && X64_LINUX_ABI`）：
   ```c
   __attribute__((import_module("linux"), import_name("syscall")))
   extern i64 __x64_linux_syscall(i64 nr, i64 a1, i64 a2, i64 a3,
                                  i64 a4, i64 a5, i64 a6);
   ```
   同时把 10 个 `env.__x64_host_*` 声明/定义收进 `#if !X64_LINUX_ABI`
   （wasm32 默认构建保持原样）。
2. **所有 `__x64_host_exit` 调用点**改为 `guest_exit(...)`：
   - 变体：runtime 内部失败（坏地址、trap、预算失败、`__x64_rdtsc` 宿主失败）
     调 `__x64_linux_syscall(231, code & 0xff, ...)`；guest 自己的
     `exit(60)/exit_group(231)` 则转发**原号** `nr` 和 `a1 & 0xff`。导入返回
     则 `__builtin_trap()`；不要指望它返回。
   - 默认/native：`guest_exit` 调 `__x64_host_exit(status)`，行为不变。
   涉及 `__x64_bad_addr`、`__x64_trap`、`__x64_smc`、`proc_fail_budget`、
   `proc_fail_host`、`__x64_rdtsc` 的宿主失败、`__x64_syscall` 的 exit 分支。
3. **`diag_write`**：变体下改为
   `__x64_linux_syscall(1, 2, (i64)(uintptr_t)buf, len, 0,0,0)`。
   `buf` 是 wasm 线性内存里的运行时缓冲（不是 guest x64 VA），所以不需要
   `x64_addr()`；桥按 guest 偏移拷贝。默认路径继续用 `__x64_host_fd_write`。
4. **`sys_read` / `sys_write`**：
   - 保留 count 检查、`count==0` 返回 0、fd 范围检查；
   - `x64_check_range(buf,count)`；
   - 变体：`__x64_linux_syscall(0/1, fd, (i64)(uintptr_t)x64_addr(buf,count),
     count, flags, 0,0)`；
   - 默认：现有 `__x64_host_fd_read/write` 不变。
5. **`sys_close`**：变体 `__x64_linux_syscall(3, fd, 0,0,0,0,0)`。
6. **`sys_getpid`**：分发处改为变体 `__x64_linux_syscall(39, 0,0,0,0,0,0)`；
   默认 `__x64_host_getpid()`。
7. **`sys_clock_gettime`**：变体改成“一个 16 字节缓冲”：
   `x64_check_range(ts,16); __x64_linux_syscall(228, clk, (i64)x64_addr(ts,16),
   0,0,0,0);`。c6os 一次写 `tv_sec`/`tv_nsec`；不要再传两个指针。
8. **`exit/exit_group` 分发**：变体 `__x64_linux_syscall(60/231, status & 0xff,
   ...)`，返回则 `__builtin_trap()`；默认保持 `__x64_host_exit`。
9. **`sys_writev`**：变体逐项 `__x64_linux_syscall(1, fd,
   x64_addr(base,len), len, 0,0,0)`，累计短写；默认保留现有
   `__x64_host_fd_write` 循环。不要把 iovec 数组原样透传。
10. **`sys_brk` / `sys_mmap` / `sys_munmap` / `sys_arch_prctl`**：保持不变，
    继续本地实现。它们拥有 guest 地址空间或 per-context FS/GS，不能转发给
    c6os 的内核堆/单进程状态。
11. **`x64_init_stack` / argv/env**：
    - 变体下不导入 `__x64_host_argc/envc/arg/env`；
    - `tools/x64lang/linux-abi-variant.patch` 已落地：固定
      `argc=1、argv[0]="x64lang"、envc=0`，不读宿主；
    - 这是 loader 约定，不是 syscall ABI；不要把它算进 `linux.syscall`。
12. **未列出的号**：保持本地 `-ENOSYS`，不要“默认透传”。每新增一个转发号，
    必须在 runtime 里写清哪些参数是 guest 指针并调用 `x64_addr`；否则 c6os
    会把 guest 偏移当内核偏移。

### 5.3 不需要改的地方

- `src/x64/lower/int.c6` 的 `emit_syscall` 已经生成
  `call i64 @__x64_syscall(ptr %st, i64 nr, i64 a1..a6)`；lifter 不需要第二条
  syscall 路径。
- `src/x64/lift/*` 的 `@x64_addr`、`@x64_check_range` 已经是翻译边界；不要在
  lifter 里再生成 `linux.syscall` 调用。
- `./build.sh`、ELF 解析、模块窗口、容量常量（`IMAGE_MAX=256 MiB`（S6b 之前
  16 MiB）、`MODULE_MAX=64`（S6b 之前 16）、
  `SYM_MAX/MAX_FUNCS/LF_MAX_FUNCS_TOTAL=65536`）不需要为本契约改动。
- x64lang 自己的 `js/core.mjs` 宿主不是 c6os 桥；变体验收由 c6os 的 harness
  提供 `linux.syscall`。如果 x64lang 想本地 smoke，另加一个最小的
  `linux.syscall` import 对象即可，不要把它当成 c6os。

### 5.4 默认构建的回归事实

- 当前默认 `build/hello.wasm` 的导入是 10 个 `env.__x64_host_*`，0 个
  `linux.syscall`。
- 9 个测试脚本（`tests/run.sh`、`tests/m3_*.sh`、`tests/wasm_runtime.sh`、
  `tests/host_worker_smoke.mjs` 等）对导入面/宿主符号有断言；默认构建不能
  增删这 10 个 import。变体必须是 opt-in。
- `./tests/run.sh` 末行 `PASS: x64lang M4` 是默认构建的回归门禁。

## 6. 语义差异与边界

### 6.1 坏缓冲：trap 还是 -EFAULT

| 场景 | 结果 | 适用侧 |
|---|---|---|
| guest 代码访问未映射/越界地址 | `x64_addr()` trap；`__x64_bad_addr` 写 fd 2 诊断并以 guest 状态 134 退出 | x64lang |
| guest 把坏指针传给 `linux.syscall`（合成 guest/直接调用） | `-EFAULT`（14） | c6os 入口 |
| 桥拷贝前发现 guest 范围越界 | `-EFAULT` | 宿主桥 |
| 内核发现 scratch 指针越界/高 32 位非 0 | `-EFAULT` | c6os 入口 |

x64lang 正常路径不会把坏指针送进 `linux.syscall`：`x64_check_range`/`x64_addr`
先 trap。所以 `-EFAULT` 在 x64lang 路径上主要来自内核侧校验或桥的保护，不是
“guest 段错误”的替代。

### 6.2 不实现/不转发

- `mmap`/`mprotect`/`munmap`：v0 不做文件映射、`MAP_FIXED`、页保护。x64lang
  的 `sys_mmap/sys_munmap` 在 guest 线性内存里本地实现（anonymous/private）；
  c6os 新入口对 9/10/11 返回 `-ENOSYS`，不假装成功。
- `brk`：c6os 的 `g_brk` 是内核堆，不是 guest 堆；x64lang 本地实现；c6os
  新入口返回 `-ENOSYS`（或明确只对合成 guest 的内核语义，不用于 x64lang）。
- `arch_prctl`：x64lang 的 per-context FS/GS 在 `%x64.state` 里本地实现；
  c6os 不转发 158。
- `futex`/`clone`/线程/共享内存：wasm32 无线程模型；v0 不做。
- `execve`：v0 不实现；c6os 不能执行 ELF；成功不返回的语义留给以后。
- `statx`、xattr、epoll、inotify、listen/accept、ancillary data、多进程 IPC：
  见 `docs/c6os-linux-abi.md` §4.1；未收录返回 `-ENOSYS`。

### 6.3 时间

- x64 的 `clock_gettime` 已经是 64 位时间；没有 `clock_gettime64` 号。
- v0 支持 `CLOCK_REALTIME(0)`、`CLOCK_MONOTONIC(1)`；其他 clock id → `-EINVAL`。
- `gettimeofday` 的 `timezone` 是 8 字节（2×i32），不是 16；可以 NULL。
- `nanosleep` 的 `req`/`rem` 都是 16 字节；`rem` 可 NULL。

### 6.4 信号与终端

- 没有真实信号投递；v0 目标的 `rt_sigaction`/`rt_sigprocmask` 可以接受/返回
  32/8 字节缓冲，但不承诺处理器被调用，`sigsetsize` 非 8 → `-EINVAL`。
  **当前新入口对 13/14 明确 -ENOSYS**（legacy 是假成功，不能泄漏）。
- `termios` 按 36 字节内核缓冲；不要传 libc 的 60 字节结构。
- `TIOCGWINSZ/TIOCSWINSZ` 是 8 字节；没有窗口大小时给确定值（80×24）而不是
  0×0。

### 6.5 fd 与退出

- 单进程；`getpid`/`gettid` 返回运行时分配的值；独立内核没有 task 时返回 1。
- `exit/exit_group` 只记账；guest 栈由宿主桥展开（§1.4）。
- `write(2,...)` 必须能分流到 stderr（§4.11）；否则 x64lang 的 trap 诊断会
  混进 stdout，破坏字节精确断言。

### 6.6 大 I/O 与短返回

- 内核 2 MiB，scratch 有限（§2.3）；单次 `read/write` 不要让桥拷贝超过目标
  窗口。
- 短读/短写是合法 POSIX 结果；guest libc 必须循环。`writev` 逐项写时，部分
  成功返回已写字节数。
- `getdents64` 的 `d_reclen` 记录必须完整落在缓冲内；不完整就返回 `-EINVAL`，
  不要写半条记录。

### 6.7 errno 选择

- 未收录/未实现：`-ENOSYS`。
- 支持集内但对象/模式不支持：`-EOPNOTSUPP`（如 socket 选项、ancillary）。
- 参数非法（flags、clock id、sigsetsize、dup3 flags、mmap 模式）：`-EINVAL`。
- 坏指针/不可读路径：`-EFAULT`；路径过长/无 NUL：按实现返回 `-EFAULT` 或
  `-ENAMETOOLONG`，但同一调用要稳定，不能有时假成功。

## 7. 已支持 / 待支持

### 7.1 三者对账（截至复核快照）

| 面 | 现状 | 与本契约的关系 |
|---|---|---|
| `docs/c6os-linux-abi.md` §4 | x64 号、`-errno`、x64 内核缓冲（stat 144、termios 36、sigaction 32） | 规范；本契约的号/结构来源 |
| `include/c6os-linux-abi/c6os_linux_abi.h` | 完整 x86_64 号表 + 固定宽度 `struct c6os_*` + `_Static_assert` | 唯一来源；`LX_SYS_*` 只是别名 |
| `abi/wasm-linux/wasm_syscall.c6` | 二十多个 legacy 分支；44/45/46/47 = send/recv/sendto/recvfrom；7=poll；16=60 字节 termios；getcwd 不含 NUL；clock_gettime 写 16 字节缓冲 | **legacy 路径**；不能直接当新入口 |
| `abi/wasm-linux/wasm_linux_abi.c6`（M2 `cba66eb` + M2b `0610d45`） | 新入口 `linux_syscall`（`i64×7`）：`nr` 高位 -EINVAL、白名单转发、socket/sig/brk 明确 -ENOSYS、getcwd 补 NUL、exit 记账 | **规范入口**；§7.2 的当前实现 |
| `tools/wasm-linux-abi/run-x64lang-guest.mjs` | 合成 guest 端到端；有 `linux_syscall` 时规范优先、无宿主号表；旧内核才回退 `lx_syscall_wasm` | **规范模式**；回退不是验收 |
| `tools/wasm-linux-abi/check-linux-syscall.mjs`（M2 `cba66eb` + M2b `0610d45`） | 直接驱动 `linux_syscall`/`linux_exit_code`；48 checks（含 `linux_syscall_arity=7`） | 新入口的直接门禁 |
| x64lang `wasm/x64_runtime.c` | 默认 10 个 `env.__x64_host_*`；`__x64_syscall` switch 12 个号；无 `linux.syscall` | 默认构建；变体加 1 个 import、去掉 10 个 |
| `tools/x64lang/linux-abi-variant.patch`（`503ba62`） | `--linux-abi` 变体：只导入一条 `linux.syscall`（7×i64）、`argc=1`、clock_gettime 单缓冲、writev 本地、brk/mmap 本地 | x64lang 侧实现参考；默认构建不变 |
| x64lang `src/x64/lower/int.c6` | 每个 `syscall` 生成 `@__x64_syscall(st,nr,a1..a6)` | 不需要改；runtime 是唯一转发点 |

### 7.2 已支持（新入口当前实现：M2 `cba66eb`）

`abi/wasm-linux/wasm_linux_abi.c6` 的 `linux_syscall` 当前承接：

| nr | call | 当前状态/边界 |
|---:|---|---|
| 0 | read | 转发 `wasm_syscall`；坏指针 -EFAULT；fd 0 经 `c6_wasm_read` |
| 1 | write | 转发；fd 1/2 都落到 `c6_wasm_write`，fd 2 分流**未实现** |
| 3 | close | 转发 |
| 5 | fstat | 转发；144 字节；直接门禁断言 `st_mode`/`st_nlink` |
| 7 | poll | 转发 legacy；内核丢弃 timeout `a2`（宿主仅 fd0 可能等待），需按 x64 校正或改用 ppoll |
| 8 | lseek | 转发 |
| 16 | ioctl | 转发 legacy；**仍是 60 字节 termios，契约要求 36，未达标** |
| 32 | dup | 转发 |
| 33 | dup2 | 转发 |
| 35 | nanosleep | 转发 |
| 39 | getpid | 转发 |
| 72 | fcntl | 转发；只支持 F_GETFL/F_SETFL |
| 79 | getcwd | 专用：返回含结尾 NUL；size 0/>4096 -EINVAL；装不下 -ERANGE |
| 96 | gettimeofday | 转发；timeval 16 + timezone 8 |
| 186 | gettid | 转发 |
| 228 | clock_gettime | 转发；一个 16 字节 timespec |
| 257 | openat | 转发 |
| 292 | dup3 | 转发 |
| 60/231 | exit/exit_group | 记账低 8 位，返回 0；桥抛 `GuestExit`；不调 `c6_wasm_exit` |

直接门禁 `check-linux-syscall.mjs` 已覆盖：`nr=0x100000000/-1 -> -22`、
`9999 -> -38`、write 字节精确、坏指针 -14、dead fd -9、clock 16 字节、
getcwd 含 NUL、fstat 144 字节、exit 记账、16 个 reject、legacy 导出仍在
（M2b `0610d45` 后 48 checks，末行
`PASS: wasm-linux-abi canonical linux_syscall`）。
被转发的 `lseek/dup/fcntl/nanosleep/openat/dup3/gettimeofday` 还没有逐号单测；
它们的行为继承 legacy，新增用例时按 §3.1 的目标语义核对。

**明确拒绝（当前 -ENOSYS，不是缺陷）**：`brk(12)`、`rt_sigaction(13)`、
`rt_sigprocmask(14)`、`socket/connect/sendto/recvfrom/sendmsg/recvmsg/listen/
getsockname/getpeername/socketpair/getsockopt/accept4/recvmmsg`
（41/42/44/45/46/47/50/51/52/53/55/288/299）。这些在 legacy 有分支，但新入口
不能复用：号义不同（44/45/46/47）、假成功（sig*）、或没有跨内存指针拷贝表
（socket 族）。**legacy 路径**的 `wasm_syscall()`/`lx_syscall_wasm()` 仍服务
musl/agent/TUI；它的 brk 是内核堆、sig* 假成功、44/45/46/47 旧号、ioctl 60、
getcwd 无 NUL。不要把 legacy 的行为当成新入口已支持。

### 7.3 待支持（新入口需要新写）

- 网络（当前明确 -ENOSYS）：`socket(41)`、`connect(42)`、`sendto(44)`、
  `recvfrom(45)`、`sendmsg(46)`、`recvmsg(47)`、`shutdown(48)`、`bind(49)`、
  `getsockname(51)`、`getpeername(52)`、`setsockopt(54)`、`getsockopt(55)`、
  `accept4(288)`、`recvmmsg(299)`。实现时按 §3.1 的 x64 号义（44=sendto、
  45=recvfrom、46=sendmsg、47=recvmsg）和 §3.4 的二级指针规则。
- 信号（当前明确 -ENOSYS）：`rt_sigaction(13)`、`rt_sigprocmask(14)`；
  结构 32/8 字节，sigsetsize=8。
- 文件/路径：`newfstatat(262)`、`chdir(80)`、`mkdirat(258)`、`unlinkat(263)`、
  `renameat(264)`、`symlinkat(266)`、`readlinkat(267)`、`fchmodat(268)`、
  `faccessat(269)`、`fchownat(260)`、`faccessat2(439)`、`truncate(76)`、
  `ftruncate(77)`、`fsync(74)`、`fdatasync(75)`、`flock(73)`、`getdents64(217)`。
- 进程/信息：`uname(63)`、`sysinfo(99)`、`pipe2(293)`、`prlimit64(302)`、
  `getrandom(318)`、`set_tid_address(218)`、`getuid/getgid/geteuid/getegid/
  getppid(102/104/107/108/110)`、`kill(62)`、`tkill(200)`、`tgkill(234)`、
  `sched_yield(24)`、`set_robust_list(273)`、`get_robust_list(274)`。
- I/O 向量：`readv(19)`、`writev(20)`（c6os 侧；x64lang 变体逐项 write 是本地
  实现）、`ppoll(271)`。
- 文件时间：`utimensat(280)`。
- xattr 家族 188..199、`syslog(103)`：规范 §4 收录，但优先级低；未实现前
  `-ENOSYS`。
- `execve(59)`：v0 不实现。

### 7.4 不转发（x64lang 本地）

`brk(12)`、`mmap(9)`、`munmap(11)`、`mprotect(10)`、`arch_prctl(158)`、
`writev(20)`（v0 逐项本地 `write`）。这些不是 c6os 的能力缺口，而是地址空间
归属：c6os 不能拥有 guest 的堆/映射/TLS。

### 7.5 未收录

未在 §7.2/§7.3 列出的号（`clone`/`fork`/`vfork`/`futex`/`execve`/`statx`/
`epoll*`/`inotify*`/`listen`/`accept`/`shm*`/`mq_*` 等）一律 `-ENOSYS`；不得
用近似调用冒充。`docs/c6os-linux-abi.md` §4.1 的分类仍然有效。

## 8. 两套号表：不得混用

| nr | legacy `env.uya_wasm_syscall` | x64 `linux.syscall` | 备注 |
|---:|---|---|---|
| 7 | poll（内核丢弃 timeout） | poll（x64 timeout ms；v0 可选，主用 ppoll 271） | 同号不同语义 |
| 16 | ioctl，60 字节 libc 风格 termios | ioctl，36 字节内核 termios | 同号，结构不同；当前新入口仍转发 60，未达标 |
| 44 | send(fd,buf,len,flags) | sendto(fd,buf,len,flags,addr,addrlen) | 同号不同调用 |
| 45 | recv(fd,buf,len,flags) | recvfrom(fd,buf,len,flags,addr,addrlen) | 同号不同调用 |
| 46 | sendto(fd,buf,len,flags,addr,addrlen) | sendmsg(fd,msghdr,flags) | 同号不同调用 |
| 47 | recvfrom(fd,buf,len,flags,addr,addrlen) | recvmsg(fd,msghdr,flags) | 同号不同调用 |
| 60 | exit（task exit，返回 0） | exit（内核记账返回 0，桥抛异常） | 语义不同 |
| 231 | 未实现 | exit_group（内核记账返回 0，桥抛异常） | 新增 |
| 79 | getcwd（当前不含 NUL） | getcwd（含 NUL） | 语义修正 |

规则：

1. `abi/wasm-linux/wasm_abi.h` 的 `WASM_LX_SYS_*` 和
   `WASM_TERMIOS_SIZE=60` 是 **legacy**；不要为了新入口改它们。
2. 新入口用 `C6OS_NR_*`/`LX_SYS_*`（`include/c6os-linux-abi/c6os_linux_abi.h`
   是唯一来源），不另写一套数字。
3. `wasm_syscall()`/`lx_syscall_wasm()` 与 `linux_syscall()` 必须是两个独立
   函数/导出；不要让一个的号表路由到另一个。
4. 桥的号表也必须分两套；M3 harness 已改成“规范优先”：有 `linux_syscall`
   时不再有宿主白名单，`LEGACY_KNOWN` 只用于旧内核回退。回退模式不得作为
   验收；不要恢复双解释。

## 9. 验收矩阵

所有命令在 c6os worktree 根执行，除非注明 `cd /media/winger/_dde_data/x64lang`。
工具链 pin：默认 `WASM_C6=$(C6_ROOT)/tcc/c6` 是 c6c 0.6.7，明确拒绝
`--target=wasm32-unknown-unknown`；wasm32 构建必须用
`WASM_C6=/home/winger/.c6os/bin/c6.bak`（c6 0.6.3）。

### G0 工具链前置

```sh
/home/winger/.c6os/bin/c6.bak --version
# 期望：c6 0.6.3 (TinyCC 0.9.28rc)
/home/winger/c6/tcc/c6 --version
# 期望：c6c 0.6.7；用它编 wasm32 会报“不认识的 --target=wasm32-unknown-unknown”
```

通过标准：pin 编译器能编 wasm32；默认编译器不能。不要在没有 pin 的情况下
声称 wasm 构建通过。

### G1 M2/M3：规范入口 + 合成 guest

```sh
WASM_C6=/home/winger/.c6os/bin/c6.bak make -B check-wasm-linux-abi
```

等价于先 `make build/wasm-core/c6os.wasm`，再串跑：

```sh
node tools/wasm-linux-abi/check-linux-syscall.mjs
node tools/wasm-linux-abi/run-x64lang-guest.mjs
```

通过标准：

- `check-linux-syscall.mjs` 末行
  `PASS: wasm-linux-abi canonical linux_syscall`；M2b `0610d45` 后是 48 checks
  （含 `linux_syscall.length === 7` 的 `linux_syscall_arity=7` 断言）；覆盖
  `nr=0x100000000/-1 -> -22`、`9999 -> -38`、write 字节精确、坏指针 -14、
  dead fd -9、clock_gettime 16 字节、getcwd 含结尾 NUL、fstat 144 字节、
  exit/exit_group 记账、16 个 reject、legacy `lx_syscall_wasm` 仍导出。
- `run-x64lang-guest.mjs` 末行
  `PASS: wasm-linux-abi x64lang-shaped guest`；guest 只导入 1 条
  `linux.syscall(function)`；stdout 字节精确等于
  `c6os wasm-linux-abi: hello from x64lang-shaped guest\n`；桥边界
  `nr=0x100000000n -> -22n`、`nr=9999n -> -38n`、`write(1,0xfffffff0,64) -> -14n`；
  `getcwd` 返回含 NUL、`getpid` 返回 1；`c6_wasm_exit` 未被调用。
- 如果内核没有 `linux_syscall`，harness 会 warn 并回退 legacy；回退输出不是
  通过（getcwd NUL 等断言会失败）。不要用回退结果交差。

注意：`linux_syscall` 的 7 参数由 M2b `0610d45` 补齐；`check-linux-syscall.mjs`
先断言 `linux_syscall.length === 7`（`linux_syscall_arity=7`），harness 也始终
传满 6 个 guest 参数。G1 必须用含 `0610d45` 的内核跑；6 参数版本只能证明
白名单，不能证明 ABI 完整。

### G2 M4：x64lang 真 hello，字节精确

**G2a（x64lang 侧，已记录可跑）**：按 `tools/x64lang/linux-abi-variant.patch`
在 x64lang 基线 `72a8bb5` 上打补丁，然后：

```sh
cd <x64lang clone>   # 干净基线 72a8bb5；勿在并发修改的工作树上打补丁
./build.sh
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/fixtures/hello.c -o build/fixtures/hello
./build/x64lang build/fixtures/hello -o build/hello-linux-abi.ll
./scripts/build-wasm.sh --linux-abi build/hello-linux-abi.ll \
    build/hello-linux-abi.wasm
node tests/linux_abi_host.mjs build/hello-linux-abi.wasm \
    --expect-exit 0 --expect-out tests/expected/hello.out
```

通过标准（`tools/x64lang/README.md` 记录的实测）：

- `imports: 1 [{"module":"linux","name":"syscall","kind":"function"}]`；
- `ok: ... the only import is the function linux.syscall`；
- stdout 27 字节逐字节等于
  `hello from c6 x64 frontend\n`（hex
  `68656c6c6f2066726f6d206336207836342066726f6e74656e640a`）；
- `ok: ... exit code 0 matches --expect-exit 0`。

这个宿主只实现 `write(1)`、`exit(60)`、`exit_group(231)`，其余号返回 -38，
所以它证明“变体产物形状/hello 字节”，**不证明 c6os 侧端到端**。

**G2b（c6os 侧端到端，M4 `f2423f8` 已提供模式）**：用
`WASM_LINUX_ABI_GUEST` 指向真实产物，`run-x64lang-guest.mjs` 跳过合成 guest
编译，直接实例化该 wasm：

```sh
cd <c6os worktree>
WASM_LINUX_ABI_GUEST=/media/winger/_dde_data/x64lang/build/hello-linux-abi.wasm \
  node tools/wasm-linux-abi/run-x64lang-guest.mjs
```

通过标准（`tools/wasm-linux-abi/README.md` 记录了 hello 实测）：

- `guest_mode=external`；`guest_imports=linux.syscall:function`（恰好一条，
  多一条/少一条/换 module 都失败）；
- exports 含 `memory`/`_start`；`guest_sentinel=GuestExit code=0`；
- `stdout_hex=68656c6c6f2066726f6d206336207836342066726f6e74656e640a`
  （27 字节，等于 `tests/expected/hello.out`）；
- 内核无 trap；`c6_wasm_exit` 未调用；`linux_exit_code()` 与 guest 退出码一致；
- 末行 `PASS: wasm-linux-abi x64lang-shaped guest`。

这个模式不断言合成文本，操作者要把 `stdout_hex` 与
`tests/expected/hello.out` 比对；它不在默认 `make check-wasm-linux-abi` 里，
是可选的真实产物门。

同时跑默认构建回归：

```sh
cd /media/winger/_dde_data/x64lang && ./tests/run.sh
# 末行必须是 PASS: x64lang M4；这个检查不打开 X64_LINUX_ABI
```

### G3 uya-agent --version：真 7.6 MB ELF

先取原生基准：

```sh
/home/winger/.local/bin/uya-agent --version
# 期望：uya-agent 1.0.0
```

提升并运行：

```sh
cd /media/winger/_dde_data/x64lang
./build/x64lang /home/winger/.local/bin/uya-agent -o build/uya-agent.ll
./scripts/build-wasm.sh --linux-abi build/uya-agent.ll build/uya-agent-linux-abi.wasm
```

```sh
cd <c6os worktree>
/home/winger/.local/bin/uya-agent --version > build/uya-agent.version.native
WASM_LINUX_ABI_GUEST=/media/winger/_dde_data/x64lang/build/uya-agent-linux-abi.wasm \
  node tools/wasm-linux-abi/run-x64lang-guest.mjs
# 再把打印的 stdout 与 build/uya-agent.version.native 逐字节比较
```

通过标准：

- guest 导入面只有 `linux.syscall`；
- stdout 与原生 `uya-agent --version` 逐字节相等（当前为
  `uya-agent 1.0.0\n`）；退出码 0；
- 任何 `-ENOSYS` 都算失败，并把缺失号记入 §7.3，不得用假成功绕过。

前置条件：x64lang 的转发集必须覆盖 `--version` 路径实际使用的号（glibc 启动
通常涉及 `arch_prctl`/`brk`/`mmap`/`openat`/`read`/`fstat`/`close`/`getrandom`/
`prlimit64`/`set_tid_address` 等），c6os 对应实现必须已落地。这是本矩阵里
最难的一步；在它通过前，G1/G2 仍然是有效门禁。

**当前状态：未实测。** `tools/x64lang/linux-abi-variant.patch` 的
`tests/linux_abi_host.mjs` 只实现 write/exit，不能跑 agent；c6os 侧用
G2b 的 `WASM_LINUX_ABI_GUEST` 模式。G3 的前置号集是估计，实测时会把缺失号
写进 §7.3，不得为了过门而假成功。

### G4 TUI：legacy 路径回归

TUI 的 agent 产物是 Windows-target wasm（`uya_win_*`），不是 x64 ELF；因此
TUI 门禁走 legacy `env.uya_wasm_syscall` 路径，证明新 ABI 没有破坏旧路径：

```sh
WASM_C6=/home/winger/.c6os/bin/c6.bak make check-wasm-browser-tui
```

通过标准：末行 `B3-OK`。`SKIP: no egress (...)` 只表示环境没有出网/配置，
不算通过；此时记录为环境阻塞，不改成假成功。

可选加跑：

```sh
WASM_C6=/home/winger/.c6os/bin/c6.bak make check-wasm-browser-hi
# 通过：PASS: wasm uya-agent hi (reply: ...)
```

### G5 回归门禁

```sh
make check-abi-tables
# M1 号表/结构/文档对账，期望 exit 0
WASM_C6=/home/winger/.c6os/bin/c6.bak make -B check-wasm-core
# 末行 PASS: wasm core
WASM_C6=/home/winger/.c6os/bin/c6.bak make -B check-wasm-load
# 末行 PASS: wasm dynamic load
```

x64lang 默认构建的完整回归见 G2 的 `./tests/run.sh`。M3 harness 在过渡期也要
保持 `PASS: wasm-linux-abi x64lang-shaped guest`。

## 10. 回归护栏

1. **legacy 不动**：`abi/wasm-linux/wasm_syscall.c6` 的 `wasm_syscall()`/
   `lx_syscall_wasm()`、`abi/wasm-linux/wasm_abi.h` 的 legacy 号
   （44/45/46/47）、`WASM_TERMIOS_SIZE=60`、`web/host-worker.js` 的
   `agentSyscall`/`uya_wasm_syscall` 路径保持原样。TUI/B2/B3 依赖它们。
   musl/BusyBox 的 i32 guest 仍绑定 `env.uya_wasm_syscall`（i32 适配器），
   不能把 i64×7 的 `linux.syscall` 直接绑给它（wasm 导入类型严格，
   i32×7 与 i64×7 不等价）；两条路径由不同宿主适配器选择。
2. **新入口独立**：`linux_syscall` 是新的导出，号表/白名单/拒绝表独立；可以
   复用 legacy 的**实现**（参数/返回一致的转发），但不得复用 legacy 的号义/
   假成功。`wasm_linux_abi.c6` 的 `lx_forward_nr`/`lx_reject_nr` 是这条界线；
   两套号表不得混用（§8）。
3. **x64lang 默认不变**：`X64_LINUX_ABI` 未定义时，`wasm/x64_runtime.c` 仍
   产出 10 个 `env.__x64_host_*` import；9 个测试脚本的导入面断言不能红。
   变体只通过 `--linux-abi`/`X64_LINUX_ABI=1` 打开。
4. **号表单一来源**：新入口只引用
   `include/c6os-linux-abi/c6os_linux_abi.h`（`C6OS_NR_*`/`struct c6os_*`）；
   `make check-abi-tables` 必须通过。新增号时同步
   `tools/c6os-linux-abi/linux-x64-table.mjs`/`known-gaps.tsv`（如果涉及）。
5. **M3 harness 已规范优先**：`run-x64lang-guest.mjs` 有 `linux_syscall` 时不再
   使用宿主号表，`nr` 检查/白名单/exit 记账由内核负责；`LEGACY_KNOWN` 只用于
   旧内核回退。回退输出不是验收；否则证据只证明“桥对了”，不证明
   “c6os 入口对了”。
6. **getcwd NUL**：新入口已返回含结尾 NUL 的长度；`check-linux-syscall.mjs`
   和合成 guest 都断言 `buf[r-1] == 0`。legacy 的“不含 NUL”只保留给旧路径，
   不要把新入口改回去。
7. **termios 两套**：legacy 60 字节路径保留；新入口目标 36 字节路径独立。
   **当前新入口仍转发 legacy 60，未达标**；在补 36 之前不要声称 x64 termios
   已支持，也不要用一次“统一”把 TUI 的 60 字节协议改掉。
8. **fd 2**：新入口的 stderr 分流不能改变 legacy 的 stdout 捕获；M3/M4 的
   stdout 断言必须只看到 guest 的 fd 1 字节。

## 11. 待决策点

这些点不影响入口签名，但影响实现；在对应里程碑前必须拍板：

1. **exit 记账/导出名**：当前实现已落定为 `linux_syscall` +
   `linux_exit_code() -> i64`；内核记账后返回 0，桥在 `nr=60/231` 时抛
   `GuestExit`。不再用“内核返回哨兵值”的方案；如果改名，桥必须能读到状态。
2. **fd 2 分流**：桥记录当前 write fd + `c6_wasm_write` 分流（推荐，零内核
   新 import） vs 新增 `c6_wasm_write_err`（所有宿主同步）。选一个。
3. **argc=1 合成**：已由 `tools/x64lang/linux-abi-variant.patch` 落地：
   `x64_init_stack()` 固定 `argc=1`、`argv[0]="x64lang"`、`envc=0`，不再声明/
   引用 4 个 `__x64_host_arg*` 导入。c6os 侧不需要知道 argv。
4. **`newfstatat` 实现**：走新的 host import `c6_wasm_fs_stat` 还是
   `open+fstat` 组合。后者对目录/符号链接语义不完整，不能冒充。
5. **`readv/writev`/`sendmsg/recvmsg` 的二级指针策略**：单 scratch 逐项搬运
   vs 每项独立 scratch；本文要求逐项搬运，但具体窗口/上限待定。
6. **`uya-agent --version` 的实际 syscall 集**：尚未用当前 x64lang 对 7.6 MB
   ELF 跑一遍 `strace`/提升；G3 的前置清单是估计，需在实现时以实测为准。
7. **TUI 的新路径**：当前只有 Windows-target TUI；Linux 终端 TUI（termios）
   的 x64 ELF 不在本契约的 G4 内。若要新路径 TUI，另立里程碑。
8. **`clock_gettime` 的 clock id**：v0 只承诺 0/1；若 guest libc 用
   `CLOCK_PROCESS_CPUTIME_ID` 等，需要在 c6os 补语义或返回 `-EINVAL`。
9. **legacy ioctl 60 与新 36 的终端状态共享**：两个缓冲是否同步（raw 模式
   来回切换）需要在实现时定；不要假设它们天然一致。
10. **7 参数补齐（已解决）**：M2 `cba66eb` 曾是 6 参数（nr+5），M2b `0610d45`
    已改成 `i64×7`；`wasm_abi.h`、导出签名、harness 和
    `check-linux-syscall.mjs` 都按 7 参数，G1 的 `linux_syscall_arity=7` 是硬断言。

## 12. 复核记录

**c6os 快照**：worktree HEAD `0610d45`
（`fix(wasm-linux-abi): canonical entry is i64 x 7`）。提交链：`0610d45`
（M2b 7 参数）→ `f2423f8`（M4 真实产物模式）→ `cba66eb`（M2 规范 i64 入口 +
门禁）→ `503ba62`（x64lang `--linux-abi` 变体补丁）→ `236d638`（M3 合成
guest）→ `7e49292`（M1 号表/检查）→ `e0ad4d0`（规范/设计文档）。本文档是
唯一新增文件。

**x64lang 快照**：HEAD
`72a8bb525b9f1f56de219cbd917a1a3841f7ac37`（`M4: cross-backend
aarch64/riscv64 runtime and atomic subset gate`）。x64lang 侧以
`tools/x64lang/linux-abi-variant.patch` 为变体参考，补丁基于该 HEAD。

**只读核对（命令 + 结果摘要）**：

- c6os 号表：从 `include/c6os-linux-abi/c6os_linux_abi.h` 的
  `enum c6os_syscall_nr` 提取 `C6OS_NR_*`，核对 read=0、write=1、openat=257、
  fstat=5、poll=7、newfstatat=262、ppoll=271、readv=19、writev=20、sendto=44、
  recvfrom=45、exit=60、exit_group=231、clock_gettime=228、gettimeofday=96、
  getcwd=79、gettid=186、ioctl=16、dup3=292、mmap=9、brk=12、arch_prctl=158；
  与 `docs/c6os-linux-abi.md` §4 一致。
- c6os 结构：`c6os_linux_abi.h` 的 `_Static_assert` 核对 stat 144、
  timespec/timeval/iovec 16、pollfd 8、msghdr 56、sigaction 32、utsname 390、
  rlimit 16、termios 36、winsize 8、sockaddr_in 16；与规范 §6 一致。
- c6os legacy：`abi/wasm-linux/wasm_syscall.c6` 的分支与
  `abi/wasm-linux/wasm_abi.h` 的 `WASM_LX_SYS_*`/`WASM_TERMIOS_SIZE=60`
  核对；确认 44/45/46/47=send/recv/sendto/recvfrom、7=poll、16 为 60 字节
  termios、getcwd 直接透传宿主长度、clock_gettime 是一个 16 字节缓冲
  （“两个指针”是 x64lang 默认 runtime 的宿主服务，不是 c6os legacy）。
- c6os 新入口：`abi/wasm-linux/wasm_linux_abi.c6` 的 `lx_nr_ok`/
  `lx_forward_nr`/`lx_reject_nr`/`linux_exit_code` 与 §1/§7.2 对齐：
  `nr` 高位 -EINVAL、未收录 -ENOSYS、socket/sig/brk 明确 -ENOSYS、getcwd
  补 NUL、exit 只记账返回 0；`linux_syscall` 在 M2b `0610d45` 是 `i64×7`。
- c6os 直接门禁：`node tools/wasm-linux-abi/check-linux-syscall.mjs` 对
  `build/wasm-core/c6os.wasm` 实测末行
  `PASS: wasm-linux-abi canonical linux_syscall`，48 checks（含
  `linux_syscall_arity=7`）；覆盖
  `nr=0x100000000/-1 -> -22`、`9999 -> -38`、write 字节精确、坏指针 -14、
  dead fd -9、clock_gettime 16 字节、getcwd `/\0`、fstat 144、exit 记账、
  16 个 reject、legacy 导出仍在。
- c6os 合成 guest：`tools/wasm-linux-abi/run-x64lang-guest.mjs` 已改为
  “有 `linux_syscall` 时规范优先”，无宿主号表；`LEGACY_KNOWN` 只用于旧内核
  回退；getcwd 断言末尾 NUL、exit 由桥抛 `GuestExit`、`c6_wasm_exit` 不调用。
- c6os 真实产物：`tools/wasm-linux-abi/README.md` 记录
  `WASM_LINUX_ABI_GUEST=hello-linux-abi.wasm` 的实测：
  `guest_mode=external`、`guest_imports=linux.syscall:function`、
  `guest_sentinel=GuestExit code=0`、`stdout_hex=68656c6c6f...640a`
  （27 字节，等于 `tests/expected/hello.out`），产物 5825 B、
  sha256 前缀 `c480fec9…d93acdc`。
- x64lang 默认导入：用 `node` 读 `build/hello.wasm` 的
  `WebAssembly.Module.imports()`，结果 10 条全部是
  `env.__x64_host_*`（write/read/close/clock_gettime/getpid/exit/argc/envc/
  arg/env），0 条 `linux.syscall`。
- x64lang runtime：`wasm/x64_runtime.c` 的 `X64_HOST_IMPORT` 块是上述 10 条；
  `__x64_syscall` 的 switch 覆盖 read/write/close/mmap/munmap/brk/writev/
  getpid/arch_prctl/clock_gettime/exit/exit_group，default `-ENOSYS`。
- x64lang lifter：`src/x64/lower/int.c6` 的 `emit_syscall` 生成
  `@__x64_syscall(ptr %st, i64 nr, i64 a1..a6)`；`src/x64/lift/addr.c6` 的
  `@x64_addr`/`@x64_check_range` 是 guest 地址翻译边界。
- x64lang 容量：`src/x64/elf.c6` 的 `IMAGE_MAX=256 MiB`（S6b 之前 16 MiB）、
  `SYM_MAX=65536`；
  `docs/m2-design.md` 的 `MAX_FUNCS/MAX_FUNCS_TOTAL=65536`。
- x64lang 变体：`tools/x64lang/README.md` 记录的实测是
  `imports: 1 [{"module":"linux","name":"syscall","kind":"function"}]`、
  hello stdout 27 字节、exit 0；默认构建仍 10 个 `env.__x64_host_*`，
  与基线 `72a8bb5` 逐字节相同（本机同一 clang）。
- 工具链：`/home/winger/.c6os/bin/c6.bak --version` 为 c6 0.6.3；
  `/home/winger/c6/tcc/c6 --version` 为 c6c 0.6.7，且
  `--target=wasm32-unknown-unknown` 报“不认识的 --target”。
- 原生基准：`/home/winger/.local/bin/uya-agent --version` 输出
  `uya-agent 1.0.0`，静态 x86_64 ELF。
- 验收目标：`Makefile` 的 `check-wasm-browser-tui` 末行由
  `tools/wasm-browser/check-tui.mjs` 打印 `B3-OK`；
  `run-agent.mjs` 的成功行为 `PASS: wasm uya-agent hi (reply: ...)`。

**未达标/待办（剩余项）**：

1. **`linux_syscall` 6 vs 7 参数（已解决）**：M2 `cba66eb` 曾是 `i64×6`（nr+5），
   M2b `0610d45` 已改成 7 参数；`check-linux-syscall.mjs` 断言
   `linux_syscall.length === 7`（48 checks），harness 传满 6 个 guest 参数。
2. **`ioctl(16)` 36 字节**：当前转发 legacy 60 字节 termios，契约要求 36。
   在补 36 字节路径前，§7.2 的 ioctl 只能算“已实现待修”。
3. **网络/信号/新号**：socket 族当前 -ENOSYS（正确拒绝 legacy 假成功），
   但 §3.1 的目标语义（44=sendto、45=recvfrom、46=sendmsg、47=recvmsg、
   sockaddr 16、addrlen inout）尚未实现；ppoll/newfstatat/readv/getdents64/
   pipe2 等也待。
4. **M4 真实产物模式**：`WASM_LINUX_ABI_GUEST` 已提供，README 记录 hello
   通过（imports 一条、stdout 27 字节、exit 0）；它不在默认
   `check-wasm-linux-abi` 里，是可选门。
5. **`uya-agent --version`**：未实测；G3 的前置号集是估计。
6. **fd 2 分流**：当前 `c6_wasm_write` 不区分 fd；x64lang trap 诊断会混进
   stdout，M4 失败路径会破坏字节断言。
7. **`poll(7)`**：当前转发 legacy，内核丢弃 timeout `a2`（宿主仅 fd0 可能
   等待）；按 x64 校正或改用 `ppoll(271)`。
8. **`linux_exit_code` 类型**：当前是 `i64`（`wasm_abi.h` 声明一致），不是
   `i32`；桥用 `BigInt.asIntN(64, ...)` 读，别截成 32 位。
9. **回退路径**：M3 harness 的 `LEGACY_KNOWN` 回退只为旧内核诊断；回退输出
   不是验收。

**仍不确定/未实测的点**：

1. `uya-agent` 7.6 MB ELF 能否被当前 x64lang 完整提升、`--version` 路径
   实际发哪些号，未跑（G3 的前置清单是估计）。
2. `newfstatat` 的实现路径（新 host import vs `open+fstat`）未定；后者对
   目录/符号链接语义不完整。
3. `readv/writev`/`sendmsg/recvmsg` 的二级指针 staging 策略与窗口上限未定。
4. TUI 的新 x64lang 路径没有 Linux 终端前端；G4 只覆盖 legacy TUI 回归。
5. `docs/c6os-linux-abi.md` 的 §4 是规范全集；本契约的首批表只覆盖
   M3/M4/TUI 主干，剩余号的参数方向在实现时按同一规则补，未逐条复核。
