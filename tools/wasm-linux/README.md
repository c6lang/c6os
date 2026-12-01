# wasm32-linux L0/L1：musl sysroot + 最小 `linux.syscall` 宿主 + c6os 桥

本目录落地 `docs/wasm-linux-generic-design.md` 的 **L0**：把通用 Linux C
源码用 **musl 的 wasm32 端口**静态编到 `wasm32`，在一个 Node 最小宿主里
通过 **`linux.syscall`** 运行，输出：

```
hello wasm32-linux
```

**L1**（本目录新增，见下文）把**同一个、一字不改的** `hello.wasm` 接到
`build/wasm-load/c6os.wasm` 的 `lx_syscall_wasm` 上，输出仍是这一行。

这不是 WASI。WASI Preview 1 的导入面是
`wasi_snapshot_preview1.fd_write(...)`，号表/结构体与 Linux 完全不同；本目录
**不使用 `node:wasi`**，也不生成 `wasm32-wasip1` 目标。ABI 是 Linux
**asm-generic** 号表（`write=64`、`exit=93`、`socket=198`、`openat=56`…），
不是 x86-64 号表。

## 固定版本与许可

| 项 | 值 |
|---|---|
| 源码 | `https://github.com/tombl/musl.git`（musl 的 wasm32 端口） |
| commit | `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f` |
| 许可 | MIT（musl）；原文见 [`LICENSE.musl`](LICENSE.musl)，构建脚本也会复制成 `sysroot/LICENSE.musl` |
| 编译器 | host `clang` 19.1.4（默认）；`MUSL_CC` 可换 wasi-sdk clang |
| 链接器 | `wasm-ld`（LLVM 19）；`MUSL_LD` 可覆盖 |
| 编译 flags | `--target=wasm32 -matomics -mbulk-memory`，静态 |

`arch/wasm32/syscall_arch.h` 把 syscall 声明为
`@import_module("linux") @import_name("syscall") long __wasm_syscall(long n, ...)`；
`crt_arch.h` 用自定义 `SYS_wasm_get_args` 向宿主收 argv/env；SjLj 只对
`wasm_longjmp.c` 和 `siglongjmp.c` 开 `-mllvm -wasm-enable-sjlj`。这些都在
上游 pin 里，本目录不改 musl 源码。

### configure 兼容处理

上游 musl 的 `configure` 在 target→ARCH 的 `case` 里**没有 wasm32**，直接
`--target=wasm32` 会报 "unknown or unsupported target"。`build-musl.sh` 只在
`build/wasm-linux/musl-build/` 的**一次性副本**里加一行：

```sh
wasm32*) ARCH=wasm32 ;;
```

然后照常跑 `./configure --target=wasm32 --disable-shared --enable-static
--prefix=<stage>`。`CFLAGS` 带 `--target=wasm32`，让 configure 的 long double
自检按 wasm32 的 64-bit `long double` 判定；真正的
`-matomics -mbulk-memory` 由 `arch/wasm32/arch.mak` 在 make 阶段追加。仓库里
的 musl 源码（`WASM_LINUX_MUSL_SRC`）本身不被修改。

## 构建 sysroot

```sh
bash tools/wasm-linux/build-musl.sh
```

产物（全部在 `build/`，已 `.gitignore`，**不入库**）：

```
build/wasm-linux/sysroot/include/          musl 头文件
build/wasm-linux/sysroot/lib/libc.a        静态 libc
build/wasm-linux/sysroot/lib/crt1.o        musl wasm32 crt
build/wasm-linux/sysroot/LICENSE.musl      musl MIT 许可证
build/wasm-linux/SOURCE-PIN                URL / commit / 工具链记录
```

脚本行为：

- 已有完整 sysroot → 直接命中缓存（`WASM_LINUX_FORCE=1` 强制重建）；
- 源码优先用 `WASM_LINUX_MUSL_SRC`（指向已有 tombl/musl checkout，不联网、
  不跑 git）；否则 clone 到 `build/wasm-linux/musl-src` 并 checkout pin；
- 不依赖 `/tmp`，不在源码树里写 `obj/`（先 `cp -a` 到 scratch），
  构建成功后删除 scratch；
- 失败时打印阶段名和退出码，并从最初的错误停下。

可用环境变量：`WASM_LINUX_MUSL_SRC`、`WASM_LINUX_BUILD_DIR`、`MUSL_CC`、
`MUSL_LD`、`JOBS`、`WASM_LINUX_FORCE`、`WASM_LINUX_KEEP_BUILD`。

musl 的静态构建本身只有“编译 + `llvm-ar` 打包”，没有链接步骤；`MUSL_LD`
（默认 `wasm-ld`）由脚本解析/校验并记录进 `SOURCE-PIN`，真正被调用是在
`check-hello.mjs` 用 `-fuse-ld=<wasm-ld>` 链接 hello 时。

## 运行与验收

```sh
node tools/wasm-linux/check-hello.mjs
```

脚本会：

1. 若 `sysroot` 缺失则调用 `build-musl.sh`；
2. 用 sysroot 编译 `hello.c`（`-nostdlib` + 显式 `crt1.o`/`-lc`，原因见下）；
3. 检查模块只导入 `linux.syscall` / `linux.get_thread_area`；
4. 在 `linux-host.mjs` 里跑 `_start`，要求 stdout **恰好**是
   `hello wasm32-linux`、退出码 0。

成功末行：

```
PASS: wasm-linux hello
```

安全扫描（全局验收的一部分）：

```sh
make check-wasm-secrets
# PASS: no wasm secrets
```

手工复现编译（`sysroot` 已就绪时）：

```sh
SYSROOT=build/wasm-linux/sysroot
clang --target=wasm32 -matomics -mbulk-memory -O2 --sysroot="$SYSROOT" \
  -nostdlib -static -Wl,--no-entry -Wl,--export=_start \
  -Wl,--export=__heap_base \
  "$SYSROOT/lib/crt1.o" tools/wasm-linux/hello.c -L"$SYSROOT/lib" -lc \
  -o build/wasm-linux/hello.wasm
node tools/wasm-linux/linux-host.mjs build/wasm-linux/hello.wasm
```

`-nostdlib` 是必要的：host LLVM 19 不带
`libclang_rt.builtins-wasm32.a`，让 clang 驱动默认加运行时会在链接时失败。
显式传 musl 的 `crt1.o` 和 `libc.a` 也保证结果是**静态、无动态链接、无
WASI**。

核对 wasm 实际导入：

```sh
node -e "const m=new WebAssembly.Module(require('fs').readFileSync('build/wasm-linux/hello.wasm'));console.log(WebAssembly.Module.imports(m))"
```

预期（当前 pin 实际结果）：

```
[
  { module: 'linux', name: 'syscall', kind: 'function' },
  { module: 'linux', name: 'get_thread_area', kind: 'function' }
]
```

## 宿主已实现的 ABI（`linux-host.mjs`）

`linux.syscall` 在 wasm 里的实际签名是
`(i32,i32,i32,i32,i32,i32,i32) -> i32`：wasm32 的 C `long` 是 32 位，不是
i64（c6os 现有的 `lx_syscall_wasm` 用 i64 是它自己的 ABI，接 L1 时要在桥里
转换）。返回值 `>= 0` 或 `-errno`。当前实现：

| nr | syscall | 行为 |
|---|---|---|
| 64 | `write` | fd 1→stdout、fd 2→stderr，其余 `-EBADF`；返回写入字节数 |
| 93 | `exit` | 抛退出哨兵，进程退出码 = `code & 0xff` |
| 94 | `exit_group` | 同 `exit`（musl `_Exit` 先发它） |
| 96 | `set_tid_address` | 返回假 pid 1（musl 启动时设置 `td->tid`） |
| 113 | `clock_gettime` | 写两个 i32（秒/纳秒）；monotonic 用 `hrtime`，其余用 `Date.now` |
| 172 | `getpid` | 返回 1 |
| 214 | `brk` | 以 `__heap_base` 为起点跟踪并按需 `memory.grow`；musl wasm32 自己的 `brk()` 在 libc 内实现，不依赖它 |
| 244 | `set_thread_area` | 记录 musl `__init_tp` 传进来的线程指针 |
| 245 | `wasm_get_args` | 在 guest 静态缓冲区写 `struct wasm_process_args`（len/envc/argc/argv/envp + 字符串） |

额外导入 `linux.get_thread_area()` 返回 244 记录的值（musl 的 `__get_tp` /
`__pthread_self`）；若程序在 `__init_tp` 之前就取线程指针，则保留一个零填充
的 guest 页作为兜底。

其它 syscall 一律返回 `-ENOSYS`。`WASM_LINUX_DEBUG=1` 会打印未实现的号。

已知边界：`printf` 走 stdio 时会先用 `ioctl(29, TIOCGWINSZ)` 判终端、再用
`writev(66)` 刷缓冲，这两个本 L0 宿主未实现，所以 `hello.c` 直接用
`write(1, ...)`。这不是 libc 的限制，只是本轮刻意保持宿主最小；L2 再补
`ioctl`/`writev` 及文件 syscall。

## L1：接到 c6os ABI（`run-c6os-hello.mjs`）

L0 的 `hello.wasm` 与 `linux-host.mjs` 都不改；L1 只是换一个宿主：同一个
wasm 模块的 `linux.syscall` 现在被翻译到 c6os 的 `lx_syscall_wasm`
（x86-64 号表）。

```sh
node tools/wasm-linux/run-c6os-hello.mjs
# stdout: hello wasm32-linux    （所有诊断在 stderr）

node tools/wasm-linux/check-c6os-hello.mjs
# 末行：PASS: wasm-linux c6os hello
```

`run-c6os-hello.mjs` 的步骤：

1. 实例化 `build/wasm-load/c6os.wasm`，提供它声明的全部 23 个
   `env.c6_wasm_*` 导入；fs/net/module-lifecycle 一律 `-ENOSYS`
   （`c6_wasm_poll_get` 返回 0）。其中 `c6_wasm_write` 把 c6os 线性内存
   `[p, p+n)` 写到 stdout，`c6_wasm_now` = `Date.now() * 1e6` ns，
   `c6_wasm_exit` 只记录退出码。
2. `c6os_init()`。
3. 用 `linux.syscall` / `linux.get_thread_area` 实例化**同一个**
   `hello.wasm` 并调 `_start`；每条 syscall 在宿主桥里按
   asm-generic → x86-64 号翻译后进 `lx_syscall_wasm`。

跨线性内存 I/O：c6os 只能解引用自己 2 MiB `WASM_MEM_LIMIT` 内的指针，所以
`write` 先把 guest buffer 拷到 c6os scratch `0x180000`（超过 512 KiB 分块），
再调用 `lx_syscall_wasm(1, fd, 0x180000, len, …)`；c6os 的 fd/console 对象
再回调 `c6_wasm_write` → stdout。这条回路就是 L1 的“(经 c6os 的
FD/console)”证据。

翻译表（`run-c6os-hello.mjs` 的 `G` / `C6` 常量）：

| guest nr | syscall | c6os nr | 桥行为 |
|---|---|---|---|
| 64 | `write` | 1 | guest buffer → scratch `0x180000` → `lx_syscall_wasm`；返回值透传 |
| 113 | `clock_gettime` | 228 | c6os 填 16 B `WasmTimespec`，桥只回写两个 i32（musl 113 回落布局） |
| 403 | `clock_gettime64` | 228 | 16 B time64 原样拷回 guest |
| 172 | `getpid` | 39 | 透传返回值 |
| 178 | `gettid` | 186 | 透传返回值 |
| 93 / 94 | `exit` / `exit_group` | — | 本地记录退出码，抛哨兵展开 `_start` |
| 244 | `set_thread_area` | — | 本地记录线程指针，返回 0 |
| 96 | `set_tid_address` | — | 本地返回 1 |
| 245 | `wasm_get_args` | — | 本地返回 0（guest 内存初始为 0 → argc=envc=0；hello 不用 argv） |
| 214 | `brk` | — | 本地 guest 堆：以 `__heap_base` 为起点按需 `memory.grow`。**不转发** c6os `brk(12)`：c6os 的 `g_brk` 属于内核自己的线性内存，`musl-wasm32` 本身也用 `memory.grow`、从不发这个号 |
| 其它 | — | — | `-ENOSYS`，保留 musl 的回落链；不按名字/号直接透传 |

典型证据（`check-c6os-hello.mjs` 会断言并回显）：

```
[c6os-hello] c6os_init=ok memory=2097152
[c6os-hello] syscall wasm_get_args(245)->0 local (zeroed args => argc=0)
[c6os-hello] syscall set_thread_area(244)->0 local thread_area=0x4047c
[c6os-hello] syscall set_tid_address(96)->1 local tid=1
[c6os-hello] syscall write(64)->19 via c6os write(1)
[c6os-hello] syscall exit_group(94)->0 local exit (unwinds _start)
[c6os-hello] forwarded syscall count=1
[c6os-hello] forwarded via c6os: write=1 (lx_syscall_wasm calls=1)
[c6os-hello] c6_wasm_write calls=1 bytes=19 (this run=19)
[c6os-hello] guest exit code=0
```

`forwarded syscall count > 0` 与 `c6_wasm_write calls > 0` 一起说明这条输出走
的是 hello → `linux.syscall` → `lx_syscall_wasm` → c6os fd/console →
宿主 `c6_wasm_write`，而不是 L0 宿主的直接 `fs.writeSync`。

模块路径可用位置参数或环境变量覆盖：

```sh
node tools/wasm-linux/run-c6os-hello.mjs hello.wasm build/wasm-load/c6os.wasm
WASM_LINUX_HELLO=... WASM_LINUX_C6OS=... node tools/wasm-linux/run-c6os-hello.mjs
```

`check-c6os-hello.mjs` 也支持 `WASM_LINUX_BUILD_DIR` / `WASM_LINUX_HELLO` /
`WASM_LINUX_C6OS`；hello 缺失时会先跑 `check-hello.mjs`（含 sysroot 构建）。

### L1 边界与实测偏差

- 只覆盖 hello 的 syscall 子集；`read/openat/fstat/statx/...` 还没做结构
  转换，桥直接返回 `-ENOSYS`，留给 L2。
- `c6_wasm_write` 没有 fd 参数：c6os 把 fd 1/2 都映射到同一个 `OBJ_TTY`
  对象，所以 L1 的 console 输出统一落 stdout，不复制 L0 的 fd 2→stderr 行为。
- `exit`/`exit_group` 在宿主展开 `_start`，不经过 c6os 调度器；
  `c6_wasm_exit` 已接上（只记录），hello 不会触发它。
- **实测修正**：`set_tid_address` 必须返回非 0（这里取 1），
  `linux.get_thread_area` 必须返回 `set_thread_area` 记录的线程指针。这一
  musl pin 的 `__init_tp` 在二者任一返回 0 时会直接 trap（`unreachable`），
  不能按“musl 只检查返回”简化成 0。L0 宿主本来就是这样实现的。
- L1 **不改** `abi/wasm-linux/`、`tools/wasm-host/run-agent.mjs`、Makefile；
  uya-agent 的 `env.uya_wasm_syscall` 路径逐字未动，回归命令仍以
  `check-wasm-core/load/uya-live` 为准。
- L1 的固定 Makefile 目标（`check-wasm-linux-c6os-hello`）本轮未加，手工
  验收就是上面两条 `node ...`。

## 进程：fork / execve / wait4（无宿主 spawn）

`linux-host.mjs` 现在支持多实例 guest 进程：每个进程有自己的线性内存、
libc 堆/mmap 记账、线程指针、fd 表与 cwd；fork 时克隆 fd 表（共享打开
文件描述，因而共享读写位置）和 VFS 视图，快照线性内存 + 全部导出的
global（至少包括 `__stack_pointer`）。

**为什么多一个 `linux.fork` 导入**：Asyncify 只能在构建时被告知的导入处
展开/回绕；普通 `linux.syscall` 导入不能事后变成挂起点。因此 fork 走一个
专用 async 导入 `linux.fork()`，guest 侧由 `forkshim.c` 定义 `fork`/`vfork`，
构建时用 `asyncify.mjs` 跑
`wasm-opt --asyncify --pass-arg=asyncify-imports@linux.fork`；`clone(220)`
这个同步系统调用本身仍返回 `-ENOSYS`。宿主在 Asyncify 展开态取快照，父进程
回绕后拿到 pid>0，子进程拿到 0；`execve(221)` 从 guest VFS 读 wasm 模块并
在同一宿主进程内实例化执行，`wait4(260)` 返回 `code<<8` 的 wait 状态。
没有 `child_process` 参与。

```sh
node tools/wasm-linux/check-fork.mjs
# 末行：PASS: wasm-linux fork/execve/wait4
```

该检查用真实 musl libc 包装（`fork`/`waitpid`/`execve`），把 `exec-test.wasm`
放到临时 guest root 的 `/prog.wasm`，再由真实 `linux-host.mjs --root <tmp>`
运行，断言子进程 `execve` 后退出 7、父进程 `wait4` 看到 status=1792。
没有 Asyncify 导出的旧模块（hello/fs-test/busybox/git）仍走原来的
单进程路径，导入列表不变。

## 信号与 TTY 中断

`rt_sigaction` 把 handler 记录为 wasm table index；`kill`/`tkill`/`tgkill`
构造 guest 内的 siginfo/ucontext，并同步调用 `__indirect_function_table`
里的 handler。SIG_DFL 是真实终止（`wait4` 看到 WIFSIGNALED），SIG_IGN 是
no-op，被 block 的信号进入 per-process pending。因此需要信号的 guest 必须
用 `-Wl,--export-table` 链接，否则 host 无法按 index 调用 handler
（`check-busybox`/`check-signal` 覆盖这条路径）。

浏览器 TTY 的 Ctrl+C 也走同一套：`tty-state.mjs` 把 VINTR（`0x03`）从输入环
消费并抛出 `errno=EINTR`/`signal=SIGINT`，`vfs.mjs` 在 `VfsError` 上保留
`signal`，`linux-host.mjs` 的 syscall 层对当前前台 guest 执行
`sysSignalSend(SIGINT, pid)`，然后返回 `-EINTR`。`cat` 等 SIG_DFL 程序被真实
终止（`cat` 的 wait 状态是 130），已装 handler 的 `top` 等程序走 handler，
输入字节不会第二次作为数据投递。ash 的 SIGINT handler 用 `longjmp` 结束，
当前 wasm32 musl 构建的 `longjmp` 是 `unreachable` trap，无法跨宿主 JS 帧
恢复；host 只在该特定 trap 且 handler 已执行后，把下一次 fd 0 read 变成一个
合成换行，让 ash 命令循环重新打印提示符，其他 handler trap 仍报错。

BusyBox 的 `FEATURES` 还包含 `CONFIG_ASH_EXPAND_PRMT`，因为浏览器 Worker
不 source `/etc/profile`，而是直接用 `PS1='${PWD} # '` 启动 `/bin/sh`；开启
该选项后 ash 每次打印提示符都会重新展开当前 guest cwd，`cd` 后提示符随之
变化，而不是 Worker 里硬编码的静态字符串。镜像里的 43 个 applet 不变。

## 明确不做 / 后续

- **静态程序 only**：无动态链接、无 `dlopen`、无 `fork` COW；信号是同步
  投递，不是宿主进程/异步抢占；
  只支持有源码、可静态链接的程序。
- L1 已接 c6os（见上）；下一步 L2 在同一个桥上补
  `openat/fstat/statx/read/write/lseek/close/getcwd/getdents64` 与
  `stat`/`time64` 结构转换，再编 BusyBox/coreutils 单进程矩阵。
- `Makefile` 本轮未改：L0 的 `check-wasm-linux-hello` 与 L1 的
  `check-wasm-linux-c6os-hello` 目标都还没接，当前按本文档手工跑
  `node ...`（设计文档里的“先加脚本，后接 Makefile”）。
- 不 vendor Linux 内核，也不提交 sysroot / wasm 二进制；两者都在
  `build/` 下按需生成。