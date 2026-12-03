# wasm-linux-abi：规范 i64 `linux_syscall` 与 x64lang 形状 guest 的验收

## 用途

`build/wasm-core/c6os.wasm` 现在导出**规范 i64 入口**：

```c
i64 linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5); /* -errno */
i64 linux_exit_code(void);                                               /* 0..255 */
```

宿主把它绑成 guest 的 `linux.syscall(nr:i64, a1..a6:i64) -> i64` 导入。号是
x86_64 Linux 号、返回值是 `-errno`、指针参数是**内核线性内存**偏移。实现见
`abi/wasm-linux/wasm_linux_abi.c6`（复用 legacy `wasm_syscall()` 的白名单分支，
legacy 号表/语义保持不动）。

x64lang 提升出来的模块（合成 guest 和真实产物都是这个形状）：

- 只导入一条函数 `linux.syscall(nr:i64, a1..a6:i64) -> i64`；
- 号是 x86_64 Linux 号、返回值 `-errno`、结构按 x64 布局；
- 指针参数是 guest 自己线性内存里的 32 位偏移（x64lang 的 `x64_addr()` 之后）。

c6os 只能解引用自己线性内存里的指针，所以宿主桥在 JS 闭包里按号做跨内存拷贝：

```text
guest 线性内存 --copy--> c6os scratch 0x180000 --linux_syscall--> c6os
guest 线性内存 <--copy-- c6os scratch           <--linux_syscall-- c6os
```

合成 guest（`synthetic-guest.c`）成功路径只往 fd 1 写一行固定文本，然后
`exit_group(0)`；任何检查失败都会先往 fd 1 写诊断再以非 0 退出，不静默。

## 命令

前置（默认 c6c 0.6.7 没有 wasm32 target，必须用 c6.bak）：

```sh
make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
```

三个验收（`make check-wasm-linux-abi` 就是依次跑它们）：

```sh
node tools/wasm-linux-abi/run-x64lang-guest.mjs    # 合成 guest 端到端
node tools/wasm-linux-abi/check-linux-syscall.mjs  # 直接驱动 i64 导出
node tools/wasm-linux-abi/check-socket-echo.mjs    # 真实本地 TCP echo
```

一键（同样要显式传 `WASM_C6`，目标里不硬编码工具链）：

```sh
make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak
```

两个脚本都读同一份 `build/wasm-core/c6os.wasm`（第一个位置参数可覆盖）。
末行固定 `PASS: ...`，失败打印 `FAIL: ...` 并 exit 1。合成 guest 由 runner 用
clang 每次重编，产物只落在 `build/wasm-linux-abi/synthetic-guest.wasm`。

环境变量：`WASM_LINUX_ABI_C6OS`（内核 wasm 路径）、
`WASM_LINUX_ABI_BUILD_DIR`（产物目录）、`WASM_LINUX_ABI_CLANG`（编译器）、
`WASM_LINUX_ABI_GUEST`（跑外部 wasm，见下节）。

## 用真实 x64lang 产物跑（可选，不进 Makefile）

`WASM_LINUX_ABI_GUEST=<path>` 非空时**跳过**合成 guest 编译，直接实例化该
wasm。它用于跑真实 x64lang 提升出来的产物，产物留在仓库外、只按路径引用
（**不要**把 wasm 拷进本仓库）：

```sh
WASM_LINUX_ABI_GUEST=/tmp/x64lang-abi-verify/build/hello-linux-abi.wasm \
  node tools/wasm-linux-abi/run-x64lang-guest.mjs
```

这个模式仍然断言：

- imports **恰好一条** `linux.syscall(function)`（多一条、少一条、换 module
  都失败）；
- exports 含 `memory:memory` 与 `_start:function`；
- exit 仍必须经 `linux.syscall` 的 sentinel 展开：`_start()` 不能正常返回
  （返回即说明 exit 没被接住，会落到 x64lang 的 `__builtin_trap()`），
  `c6_wasm_exit` 不能被调用，内核不能 trap，退出码必须是 0，canonical 内核的
  `linux_exit_code()` 必须与 guest 退出码一致。

不再断言合成文本；改为打印 guest 的 stdout（hex + UTF-8 可打印文本 + 字节数）、
退出码/退出号，以及 guest 自己发起的每一条 `linux.syscall` 与返回值（最多 64
条，失败时同轨迹也会打到 stderr），用来区分是 x64lang 侧传参问题还是 c6os 侧
语义问题。

### 实测（`hello-linux-abi.wasm`，sha256 `c480fec9…d93acdc`，5825 B）

```text
guest_mode=external
guest_imports=linux.syscall:function
guest_memory=21233664
guest_sentinel=GuestExit code=0
stdout_hex=68656c6c6f2066726f6d206336207836342066726f6e74656e640a
stdout_text="hello from c6 x64 frontend\n"
stdout_bytes=27 kernel_write_calls=1 guest_exit=0 exit_nr=60
guest_syscall_calls=2
guest_syscall write(1, 10080, 27, 0, 0, 0) = 27n
guest_syscall exit(0, 0, 0, 0, 0, 0) = sentinel exit 0
PASS: wasm-linux-abi x64lang-shaped guest
```

即 x64lang 的 `tests/expected/hello.out` 逐字节一致（27 B）、`exit(60)` 退出码
0；`write` 的指针是 x64lang `x64_addr()` 之后的本线性内存偏移（10080），c6os
侧只做跨内存拷贝与规范语义，不需要为真实产物加任何特例。

`make check-wasm-linux-abi` 现在有三个 gate：合成 guest、直接驱动 `i64` 导出、
以及真实本地 TCP echo（见下节）。真实 x64lang 产物仍是可选环境变量，不进
Makefile（避免依赖仓库外的 `/tmp` 产物和 x64lang 工具链）。

## 真实 Node TCP 宿主（C6_WASM_NET=1）与 echo 验收

`run-x64lang-guest.mjs` 默认把 `c6_wasm_socket_*` 全部实现为 `-ENOSYS`（保持
既有 gate 的确定性）。设置 `C6_WASM_NET=1` 后，socket imports 改由
`tools/wasm-host/imports.mjs` 的**同一个** `makeImports({memory})` 实例接住，
`memory` 就是 `c6os.exports.memory`；网络 I/O 走 `tools/wasm-host/net-worker.mjs`
的真实 Node `net`/`dgram`，没有解释器回退，也没有假的成功返回值。宿主桥仍负责
guest 线性内存 ↔ 内核 scratch 的 sockaddr/payload 拷贝。

`check-socket-echo.mjs` 是该路径的验收：它在 127.0.0.1:0 起一个真实
`net.createServer` echo listener，用 canonical wasm32 guest 配方编译
`echo-guest.c`（`clang --target=wasm32 ... --sysroot=build/wasm-linux/sysroot
-nostdlib`，端口用 `-DC6_ECHO_PORT=` 带入），然后：

- `C6_WASM_NET=1`：guest 走 `socket(41)` → `connect(42)` →
  `sendto(44,"ping")` → `recvfrom(45)`，再 echo `"pong"`；要求 guest exit 0、
  stdout 精确 `echo-ok\n`、server 恰好 1 条连接且收/回的字节精确
  `pingpong`（hex `70696e67706f6e67`）；
- `C6_WASM_NET` 未设置/为 0：同一个 guest 必须在 `socket(41)` 先得到
  `-ENOSYS`（trace 里 `socket(...) = -38n`），证明默认行为没有变化。

单独运行（`c6os.wasm` 作为唯一位置参数，或留空用默认 build 产物）：

```sh
node tools/wasm-linux-abi/check-socket-echo.mjs
node tools/wasm-linux-abi/check-socket-echo.mjs build/wasm-core/c6os.wasm
```

成功末行固定 `PASS: wasm-linux-abi TCP echo`。`make check-wasm-linux-abi`
已经把它作为第三条命令；`make` 本身不设置 `C6_WASM_NET`，由脚本给子进程设置。

## check-linux-syscall.mjs 断言（直接驱动导出，不经过 guest）

- `linux_syscall` 导出 arity 为 7（`linux_syscall.length === 7`，输出
  `linux_syscall_arity=7`）：即 nr + a0..a5，第 6 个系统调用参数不会被丢弃；
- `linux_syscall(0x100000000, …) == -22`（`nr` 高 32 位非 0，含负数）、
  `linux_syscall(9999, …) == -38`；
- `write(1, ptr, n)` 的字节经 `c6_wasm_write` 精确捕获；坏内核指针 → `-14`；
- `clock_gettime(228, 0, ptr)` 写 16 字节且 `tv_sec > 0`；
- `getcwd(79, ptr, 64) == 2` 且 `ptr` 处是 `/\0`（返回值含结尾 NUL）；
- `fstat(5, 1, ptr)` 写满 144 字节的 x64 `struct stat`；
- `exit_group(0) == 0` 且 `linux_exit_code() == 0`，`exit_group(7)` 后为 7，
  `exit(60, 3)` 后为 3（低 8 位），全程不调 `c6_wasm_exit`；
- `brk(12)` / `rt_sigaction(13)` / `rt_sigprocmask(14)` 各回 `-38`；
- socket 客户端子集 `41/42/44/45/55` 映射到 legacy socket 通道（44→46、
  45→47），46/47/48/49/50/51/52/53/54/288/299 仍回 `-38`；
- legacy `lx_syscall_wasm` 仍在且语义未变（brk 仍回内核堆 0x100000、
  rt_sigaction 仍是假成功 0）。

## 规范入口覆盖的东西

- `0 read`、`1 write`、`3 close`、`5 fstat`、`7 poll`、`8 lseek`、`16 ioctl`、
  `32 dup`、`33 dup2`、`35 nanosleep`、`39 getpid`、`72 fcntl`、
  `96 gettimeofday`、`186 gettid`、`228 clock_gettime`、`257 openat`、
  `292 dup3`：参数/返回原样复用 `wasm_syscall()`；
- `60 exit` / `231 exit_group`：只把低 8 位记进内核（`linux_exit_code()`），
  返回 0，由宿主桥抛 `GuestExit` sentinel 展开 guest 栈；
- `79 getcwd`：调 `c6_wasm_fs_getcwd` 后在 `buf[r]` 补 NUL、返回 `r+1`，
  `size==0`/`size>4096` → `-EINVAL`，装不下 → `-ERANGE`。

## 已知缺口（规范入口明确回 -ENOSYS，不做近似成功）

1. **brk(12)**：内核的 brk 是内核堆，不能冒充 guest 堆；x64lang guest 的 brk
   必须由宿主在 guest 线性内存里实现。
2. **rt_sigaction(13)/rt_sigprocmask(14)**：浏览器/独立内核里没有真信号，
   legacy 的"假成功"不再从规范入口暴露。
3. **socket 族的宿主侧**：规范入口只开放客户端 TCP 子集 41/42/44/45/55；
   真实网络需要宿主提供 `c6_wasm_socket_*` 实现（本仓库的独立 harness 用
   `C6_WASM_NET=1` 接 `makeImports`，默认仍是 `-ENOSYS`）。46 sendmsg、
   47 recvmsg、48 shutdown、49 bind、50 listen、51/52 get*sockname、
   53 socketpair、54 setsockopt、288 accept4、299 recvmmsg 仍 `-ENOSYS`。
4. **mmap/mprotect/munmap/futex/clone/execve/statx** 等未收录 → `-ENOSYS`。
5. **exit 不展开栈**：独立模式没有 task，`exit/exit_group` 只记账；宿主桥靠
   sentinel 展开 guest 栈（本目录的 harness 都这么做）。

## 回退路径

旧 `c6os.wasm` 没有 `linux_syscall` 时，`run-x64lang-guest.mjs` 会打印一行
warn 并回退到 legacy `lx_syscall_wasm`（i64×7），此时保留宿主侧号白名单。
回退路径**不能**让 getcwd 断言通过（legacy 没有结尾 NUL）：它只保证旧产物
还能跑起来、失败信息明确，不会假装 PASS。

legacy `env.uya_wasm_syscall`（uya-agent）路径与 `wasm_syscall()` 分支完全没动。
