# P1 可行性实测：uya-agent Uya 源码 → C99 → wasm32 → node

## 1. 结论（实测）

**可行（最小闭环 PASS）**：`bash tools/wasm-probe/uya/run.sh` 的最后一行是
`wasm-uya-syscall-ok`，脚本退出码 0。

链路：

1. `uya build --no-split-c --c99 probe.uya -o probe.c`
   （`TARGET_OS=unknown TARGET_ARCH=unknown UYA_ROOT=/home/winger/uya/uya/lib/`）
2. `python3 preprocess.py probe.c probe.wasm.c`（见 §3 的两个补丁）
3. `clang --target=wasm32-unknown-unknown -std=c99 -O0 -fno-builtin -w
   -nostdlib -I<build>/fakeinc -include shim.c -c probe.wasm.c -o probe.o`
4. `clang --target=wasm32-unknown-unknown -nostdlib
   -Wl,--no-entry -Wl,--export=__main_argc_argv -Wl,--export-memory
   -Wl,--import-undefined probe.o -o probe.wasm`
5. `node harness.mjs probe.wasm`

实测输出摘录：

```
exports: memory,__main_argc_argv
wasm-uya-payload
syscall: nr=1 fd=1 ptr=1040 len=17 payload="wasm-uya-payload"
guest main exit=0
syscalls observed=1
wasm-uya-syscall-ok
```

wasm 文件魔数：`00 61 73 6d 01 00 00 00`（`od -An -tx1 -N8 probe.wasm`）。
`uya_syscall3` 在生成 C 里的调用点（probe.c:2355）：

```c
struct err_union_int64_t r = ({ int64_t _uya_syscall_ret =
  (int64_t)uya_syscall3((int64_t)1, (int64_t)1, (int64_t)msg, msg_len); ... });
```

`@syscall` 的 C99 codegen 实现在
`/home/winger/uya/uya/src/codegen/c99/expr.uya:1434-1502`：发射
`uya_syscallN(nr, ...)`，返回值按 Linux 约定把 `[-4095,-1]` 解释为 `-errno`
错误联合（`struct err_union_int64_t`）。

## 2. 为什么需要 shim / 两个补丁

生成的 C 把 syscall helper 写成一条 `#if/#elif` 链：
- `_WIN32 || UYA_TARGET_WINDOWS` → `uya_syscall0..6` 转发到 `uya_windows_syscall`；
- `__linux__`/`__APPLE__`/aarch64/arm32 → 内联汇编（`syscall`/`svc`）；
- **其他目标（wasm32 命中这一支）→ `#error`**（`main.uya:5654-5655`）：

```
#error "@syscall C99 backend: supported targets are Linux/Darwin x86-64, Linux/Darwin AArch64, and Linux ARM32 EABI. Other OS/arch need a backend."
```

所以 shim 的做法：
1. `shim.c` 定义 `UYA_TARGET_WINDOWS=1`，让 `#if` 选中"Windows 汇聚点"分支，
   保留生成的 `uya_syscall0..6` **static inline 包装**；
2. `preprocess.py` 删掉生成的 Windows **宿主桥**（`#if ... #define timeval
   uya_win_native_timeval ... #endif`，约 800 行 Win32/CRT 代码），避免它与
   wasm shim 里的 `uya_windows_syscall` 重复定义；
3. `shim.c` 自身把 `uya_windows_syscall` 定义为 wasm import
   `env.uya_wasm_syscall(nr,a1..a6) -> i64`；
4. `harness.mjs` 在 JS 里实现该 import：对 `nr==1`（Linux x86_64 `SYS_write`）
   从 wasm memory 读 `ptr/len` 的 payload 打印到 stdout，返回 `len`；其余号返回
   `-38`（-ENOSYS）。

生成的 C 无条件 include `<stdio.h>/<errno.h>/<math.h>`（probe.c:110-112）且在
Windows 分支 include `<windows.h>/<winsock2.h>/...`（probe.c:887-896）；本机
`clang --target=wasm32-wasi` 没有 WASI sysroot（`/usr/include/stdio.h` 需要
`bits/libc-header-start.h`，宿主 GCC 头不兼容 wasm32）。因此 `run.sh` 在
`build/wasm-probe/uya/fakeinc/` 生成最小本地桩头文件，用 `-I` 顶替；
`-nostdlib` + `--import-undefined` 使链接不依赖 libc/stdlib。

注意：clang 把带 argc/argv 的 `main` 重命名为 `__main_argc_argv`
（Uya 生成 `int32_t main(int32_t argc, char **argv)`，来自
`lib/std/runtime/entry/entry.uya`），所以 `--export=main` 找不到符号，链接要
`--export=__main_argc_argv`。harness 同时兼容 `main`/`_main`/`__main_argc_argv`。

## 3. 全量 uya-agent 编 wasm32 的适配点清单

### 3.1 构建形状
- 参考 `windows` 目标：`/home/winger/uya-agent/Makefile:264` 用
  `$(WIN_UYA) build --no-split-c --c99 $(SRC) -o build/win/single/agent.c`，
  生成阶段 `TARGET_OS=windows TARGET_ARCH=x86_64 TARGET_TRIPLE=x86_64-windows-gnu`；
  编译 `WIN_CFLAGS = -std=c99 -O0 -fno-builtin -I.`（Makefile:125），额外
  `-include src/cshim/win32_agent.h`（Makefile:119,277）。全量 wasm 也应先走
  `--no-split-c` 单 TU（避免 split-C 的每 TU 头/并发 cache 问题）。
- Makefile:270-275 的 6 个生成 C 后处理脚本是 Windows 专用的，wasm 后端不必照搬，
  但说明"生成 C 需要二次加工"是常态：
  `win_fix_init_order.py`、`win_fix_shift_ub.py`、`win_fix_socket_srv.py`、
  `win_fix_nanosleep.py`、`win_fix_gettimeofday.py`、`win_fix_nonblock.py`。
- 另需 `-include src/cshim/uya_agent_libc_protos.h`（Makefile:109-111）给无体
  `extern "libc" fn` 补原型（GCC 14+ 把隐式声明升级为错误）。wasm 侧同样要注入
  该类原型（或扩充 fakeinc），但**不能 include 系统头**（会与生成的 typedef 冲突）。

### 3.2 规模
- `/home/winger/uya-agent/src`：197 个 `.uya`（顶层 1 个），约 7.8 MB，
  `grep -R '@asm'` 在 src 下无命中 → 无内联汇编直接阻塞点（但 stdlib/生成 C 的
  syscall helper 里的 x86 `syscall`/arm `svc` 汇编已被本 shim 绕过）。
- stdlib 3.4 MB。`extern "libc" fn` 唯一符号名 ~300 个（含 libc/sys、pthread、
  math、string、TUI），全量 wasm 需要按"实际可达集合"逐个实现或 stub。

### 3.3 syscall 号（Linux x86_64，来自 `/home/winger/uya/uya/lib/libc/syscall.uya:109-190`）
代理直接使用的 `sys_*` 包装（→ `@syscall`）集中在：

| 类别 | wrapper / 号 |
|---|---|
| 进程 | `sys_fork`=57, `sys_execve`=59, `sys_waitpid`=61, `sys_exit`=60, `sys_kill`=62, `sys_tgkill`=234, `sys_getpid`=39, `sys_getppid`=110, `sys_set_tid_address`=218 |
| socket | `sys_socket`=41, `sys_bind`=49, `sys_listen`=50, `sys_accept`=43, `sys_connect`=42, `sys_send[to]`=44, `sys_recv[from]`=45, `sys_shutdown`=48, `sys_setsockopt`=54, `sys_getsockopt`=55, `sys_getsockname`=51, `sys_getpeername`=52 |
| 事件 | `sys_poll`=7, `sys_epoll_create1`=291, `sys_epoll_ctl`=233, `sys_epoll_wait`=232, `sys_futex`=202 |
| 时钟/睡眠 | `sys_nanosleep`=35, `sys_clock_gettime`=228, `sys_gettimeofday`=96 |
| 文件/目录 | `read`=0, `write`=1, `writev`=20, `open[at]`=2/257, `close`=3, `stat/fstat/lstat`=4/5/6, `newfstatat`=262, `lseek`=8, `ioctl`=16, `access/faccessat`=21/269, `getcwd`=79, `chdir`=80, `mkdir[at]`=83/258, `rmdir`=84, `unlink[at]`=87/263, `rename[at]`=82/264, `readlink[at]`=89/267, `getdents64`=217, `fcntl`=72, `pipe2`=293, `dup/dup2/dup3`=32/33/292 |
| 内存/线程 | `mmap`=9, `munmap`=11, `mprotect`=10, `brk`=12, `clone`=56, `sched_setaffinity`=203 |
| 其他 | `setrlimit`=160, `getrlimit`=97, `getuid/getgid`=102/104 |

证据（代理源码里的直接调用点，举例）：
- fork/execve：`src/tools.uya:270,296`、`src/media/cliphelp.uya:276,294`、
  `src/web/dshget.uya:117,140`、`src/web/websrv.uya:490,755`、
  `src/web/dwhchild.uya:227,293`、`src/agent/deleg.uya:1003`。
- poll：`src/rt/rtio.uya:372`、`src/rt/rtloop.uya:616`、`src/net/httpc.uya:1269,1313`、
  `src/net/httpsrv.uya:664`、`src/web/webpump.uya:322`、`src/web/whost.uya:3009`。
- nanosleep：`src/rt/rtloop.uya:684`、`src/net/retryx.uya:305`、
  `src/web/dwhchild.uya:698`。
- socket：`src/net/httpsrv.uya:155`、`src/net/httpc.uya:1337`、
  `src/net/ahttp.uya:105,305`、`src/media/clipx.uya:448`（AF_UNIX）。
- TUI/PTY ioctl：`src/web/websrv.uya:236,241,245,262,268,290,296`
  （`TIOCPTYGRANT/GNAME/UNLK`、`TIOCSPTLCK`、`TIOCGPTN`、`TIOCSWINSZ`=
  `0x5414`、`TIOCGWINSZ`=`0x5413`；Darwin 编码不同，见 websrv.uya:63-71）、
  `src/selftest/tuis_core.uya:1639-1650,1688,1803`。
- getsockopt 绕过 syscall 走 libc：`src/rt/rtio.uya:316`
  `extern "libc" fn getsockopt(...)`。

### 3.4 主要障碍（按难度）
1. **fork/execve/waitpid 无 wasm 语义**：wasm32 无进程概念，`sys_fork`(57)、
   `sys_execve`(59)、`sys_waitpid`(61) 必须在 JS harness 侧模拟（spawn 子进程或
   显式不支持）；代理的 shell 工具、MCP runner、web 会话自举、剪贴板助手都依赖它。
   连带的 `setsid`（`src/tools.uya:48`、`src/plugin/mcprun.uya:36`、
   `src/web/websrv.uya:767`）也需要 stub。
2. **socket/poll/epoll 的非阻塞语义**：代理重度依赖 `poll`(7) 的超时与 EAGAIN
   行为（见 `src/rt/rtloop.uya:319,616` 注释：Windows 桥对非 socket fd 无条件
   报就绪导致空转）。wasm 侧要么用 WASI 的 poll_oneoff、要么在 JS 里实现一套
   fd→event 映射；`sys_epoll_*`(291/233/232) 在 wasm 里没有对等物。
3. **nanosleep/gettimeofday/clock_gettime**：代理用它们做取消超时与节流；Windows
   桥曾因 `(sec,nsec)` vs 指针 ABI 错配导致静默挂死（Makefile:242-246 注释），
   wasm shim 必须严格按 Uya 侧 `TimeSpec*` 指针 ABI 实现（nr=35 两参都是地址）。
4. **DNS**：代理刻意**不用** `getaddrinfo`（NSS dlopen 在静态链接下不可用，
   `src/net/httpc.uya:530`），而是自读 `/etc/resolv.conf`（`HC_RESOLV_PATH`，
   httpc.uya:545）并发原始 UDP DNS。wasm 无文件系统/UDP → 需 JS 侧提供
   `open/read/close` + `socket/recvfrom/sendto` 或替换整条解析路径。
5. **TUI/PTY**：`ioctl`(16) 的 PTY 魔数（`TIOCSWINSZ/TIOCGWINSZ/TIOCGPTN` 等）、
   `isatty`、`tcgetattr/tcsetattr` 在 wasm 里没有对等物；web 终端功能需整体
   改造成 JS/Xterm 事件桥。`<term/wincon.uya>` 的 10 个 `uya_win_*` extern 是
   Windows 专用，wasm 下要另写等价 TUI 后端。
6. **getrandom**：`grep getrandom` 在代理 src 与 stdlib 中无命中 → 目前不是阻塞点；
   但 TLS/熵源若改用系统 RNG 需补 wasi `random_get` 桥。
7. **pthread/atomic/setjmp**：`extern "libc"` 唯一名里含完整 pthread、
   `__atomic_*`、`_setjmp/_longjmp`；单 TU wasm 需要先裁剪到实际可达集合
   （Uya 单线程/async 路径可能不需要真线程，但生成 C 仍可能引用符号）。
8. **头文件/链接**：本探针用 `fakeinc` + `-nostdlib` 绕开系统头；全量生成 C 还会
   include `<sys/mman.h>/<sys/uio.h>/<dirent.h>` 等（参考 Uya 自带
   `tests/verify_emcc_unknown_runtime.sh` 用 emcc `-include fcntl.h -include
   sys/uio.h -include sys/mman.h`），需扩充本地桩并把 libc 调用改为 wasm import。
   emcc 那条路径存在（同仓 `tests/emcc_unknown_runtime_smoke.uya` 已验证 unknown
   target 可编到 wasm），但依赖 Emscripten 的 WASI 头；本探针证明**不依赖 emcc、
   用裸 clang wasm32 也能打通**。

## 4. 复现命令与失败记录约定

- 成功路径：`bash tools/wasm-probe/uya/run.sh`，最后一行 `wasm-uya-syscall-ok`。
- 任何环节失败时脚本仍以 0 退出，并把失败原文写入
  `build/wasm-probe/uya/FAILURE.txt` 与 `build/wasm-probe/uya/run.log`；
  本文件 §1-§3 记录的是实际通过的运行结果（本次无 FAILURE.txt）。
