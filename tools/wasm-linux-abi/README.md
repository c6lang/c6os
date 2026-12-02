# wasm-linux-abi：规范 i64 `linux_syscall` 与 x64lang 形状 guest 的验收

## 用途

`build/wasm-core/c6os.wasm` 现在导出**规范 i64 入口**：

```c
i64 linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4); /* -errno */
i64 linux_exit_code(void);                                        /* 0..255 */
```

宿主把它绑成 guest 的 `linux.syscall(nr:i64, a1..a6:i64) -> i64` 导入。号是
x86_64 Linux 号、返回值是 `-errno`、指针参数是**内核线性内存**偏移。实现见
`abi/wasm-linux/wasm_linux_abi.c6`（复用 legacy `wasm_syscall()` 的白名单分支，
legacy 号表/语义保持不动）。

合成 guest（`synthetic-guest.c`）是 x64lang 提升出来的形状：

- 只导入一条函数 `linux.syscall(nr:i64, a1..a6:i64) -> i64`；
- 号是 x86_64 Linux 号、返回值 `-errno`、结构按 x64 布局；
- 指针参数是 guest 自己线性内存里的 32 位偏移（x64lang 的 `x64_addr()` 之后）。

c6os 只能解引用自己线性内存里的指针，所以宿主桥在 JS 闭包里按号做跨内存拷贝：

```text
guest 线性内存 --copy--> c6os scratch 0x180000 --linux_syscall--> c6os
guest 线性内存 <--copy-- c6os scratch           <--linux_syscall-- c6os
```

合成 guest 成功路径只往 fd 1 写一行固定文本，然后 `exit_group(0)`；任何检查
失败都会先往 fd 1 写诊断再以非 0 退出，不静默。

## 命令

前置（默认 c6c 0.6.7 没有 wasm32 target，必须用 c6.bak）：

```sh
make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
```

两个验收（`make check-wasm-linux-abi` 就是依次跑它们）：

```sh
node tools/wasm-linux-abi/run-x64lang-guest.mjs    # 合成 guest 端到端
node tools/wasm-linux-abi/check-linux-syscall.mjs  # 直接驱动 i64 导出
```

一键（同样要显式传 `WASM_C6`，目标里不硬编码工具链）：

```sh
make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak
```

两个脚本都读同一份 `build/wasm-core/c6os.wasm`（第一个位置参数可覆盖）。
末行固定 `PASS: ...`，失败打印 `FAIL: ...` 并 exit 1。guest 由 runner 用
clang 每次重编，产物只落在 `build/wasm-linux-abi/synthetic-guest.wasm`。

环境变量：`WASM_LINUX_ABI_C6OS`（内核 wasm 路径）、
`WASM_LINUX_ABI_BUILD_DIR`（产物目录）、`WASM_LINUX_ABI_CLANG`（编译器）。

## check-linux-syscall.mjs 断言（直接驱动导出，不经过 guest）

- `linux_syscall(0x100000000, …) == -22`（`nr` 高 32 位非 0，含负数）、
  `linux_syscall(9999, …) == -38`；
- `write(1, ptr, n)` 的字节经 `c6_wasm_write` 精确捕获；坏内核指针 → `-14`；
- `clock_gettime(228, 0, ptr)` 写 16 字节且 `tv_sec > 0`；
- `getcwd(79, ptr, 64) == 2` 且 `ptr` 处是 `/\0`（返回值含结尾 NUL）；
- `fstat(5, 1, ptr)` 写满 144 字节的 x64 `struct stat`；
- `exit_group(0) == 0` 且 `linux_exit_code() == 0`，`exit_group(7)` 后为 7，
  `exit(60, 3)` 后为 3（低 8 位），全程不调 `c6_wasm_exit`；
- `brk(12)` / `rt_sigaction(13)` / `rt_sigprocmask(14)` / socket 族
  （41/42/44/45/46/47/50/51/52/53/55/288/299）各回 `-38`；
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
3. **socket 族**：legacy 号表 send=44/recv=45/sendto=46/recvfrom=47 与 x64 的
   44=sendto/45=recvfrom/46=sendmsg/47=recvmsg 不同义，无法给出规范语义，也
   没有跨内存指针拷贝表；接真实网络前需要独立的 socket 通道。
4. **mmap/mprotect/munmap/futex/clone/execve/statx** 等未收录 → `-ENOSYS`。
5. **exit 不展开栈**：独立模式没有 task，`exit/exit_group` 只记账；宿主桥靠
   sentinel 展开 guest 栈（本目录的两个 harness 都这么做）。

## 回退路径

旧 `c6os.wasm` 没有 `linux_syscall` 时，`run-x64lang-guest.mjs` 会打印一行
warn 并回退到 legacy `lx_syscall_wasm`（i64×7），此时保留宿主侧号白名单。
回退路径**不能**让 getcwd 断言通过（legacy 没有结尾 NUL）：它只保证旧产物
还能跑起来、失败信息明确，不会假装 PASS。

legacy `env.uya_wasm_syscall`（uya-agent）路径与 `wasm_syscall()` 分支完全没动。
