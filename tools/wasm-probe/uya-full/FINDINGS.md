# P1b 可行性尖兵：完整 uya-agent → C99 → wasm32

## 1. 目标与结论

把 `/home/winger/uya-agent` 的**全量** Uya 源码（Makefile `SRC`，196 个
`.uya`，不含已知死代码 `src/tools.uya`）按 Windows 目标的构造方式编成单 TU
C99，再用裸 `clang --target=wasm32-unknown-unknown -nostdlib` 编链，最后用
node 实例化并跑到**第一次 syscall**。

一键复现：`bash tools/wasm-probe/uya-full/run.sh`（脚本永远以 0 退出，末行
为 `wasm-uya-full-ok` 或 `wasm-uya-full-partial`）。所有产物只落在
`build/wasm-probe/uya-full/`；P1 的 `tools/wasm-probe/uya/`、`port/wasm`、
`abi/wasm-linux`、`tools/wasm-run`、`Makefile` 一概不碰，uya / uya-agent
源码只读。

结论（实测）：**PASS**。`bash tools/wasm-probe/uya-full/run.sh` 末行
`wasm-uya-full-ok`，退出码 0。实测输出摘录：

```
sources: 196 .uya files
generated C: 36650939 bytes
clang rc=0, errors=0
link[both]: rc=0
wasm: 17066597 bytes
wasm magic: 00 61 73 6d 01 00 00 00
exports(2): memory,__main_argc_argv
entry: __main_argc_argv
extern: uya_win_envp(0 args) -> 0
extern: uya_win_prepare(0 args) -> 0
extern: sigaction(3 args) -> 0
first-syscall: nr=186 args=[0,0,0,0,0,0]
syscalls observed=1
wasm-uya-full-ok
```

`nr=186` 是 Linux x86_64 `SYS_gettid`（见 stdlib `libc/syscall.uya:188`）——
启动阶段第一个 syscall 不是 `write`，这条要写进 harness 的最小集合。生成 C
由 P1 的 ~2 千行扩展到 **35 MB / 单 TU**（`agent.o` 24 MB、`agent.wasm`
17 MB），编译约 17s。

## 2. 实际构造链

1. **源码清单**：`make -s -C /home/winger/uya-agent print-src`（196 个文件，
   顺序有意义，不手抄）。
2. **代码生成**：必须用 agent 自带启动器 `/home/winger/uya-agent/uya/bin/uya`
   （它把 `UYA_ROOT` 钉到 `uya/stdlib/lib`）。系统的
   `/home/winger/uya/uya/bin/uya` 用的是另一套 stdlib，缺少
   `DnsWaitPump` 接口，`httpc.uya:1033` 当场报「接口未定义」——这是本次
   摸到的第一个真实障碍，与 wasm 无关。命令形状：

   ```bash
   TARGET_OS=windows TARGET_ARCH=x86_64 TARGET_TRIPLE=x86_64-windows-gnu \
     /home/winger/uya-agent/uya/bin/uya build --no-split-c --c99 \
     $(make -s -C /home/winger/uya-agent print-src) -o agent.gen.c
   ```

   试过的三种失败变体（日志在 `build/wasm-probe/uya-full/logs/`）：
   - 系统 uya + windows：63 个 checker 错误（除零 / 空指针证明）；
   - 系统 uya/uya-hosted + `--no-safety-proof --no-strict-div
     --no-strict-overflow`：证明类错误降为 0，但 `接口未定义` 仍在；
   - 换 `TARGET_OS=unknown` 也救不了（同一 stdlib 缺口）。
3. **后处理** `preprocess.py`：P1 的两个补丁（系统头换本地桩、删 Win32/CRT
   宿主桥）加上 Windows 单 TU 的两个已知修复（`_rotr64` 改名、接口值初始化
   顺序交换）。全量单 TU 又暴露两个 P1 没有的障碍，补丁也只落在生成物：
   - 6 个**无条件 x86-64 内联汇编**函数（`_pthread_call_start`、
     `libc_setjmp/longjmp`、`libc_sigsetjmp/siglongjmp`、`_signal_restorer`）
     在 wasm32 上报 `unknown register name 'rax' in asm`；整体替换为 wasm
     安全空壳。`@syscall` helper 里的 `syscall`/`svc` 汇编位于未激活的
     `#if` 分支，不需要碰。
   - `_malloc_large` 用 `__builtin_return_address(2)` 记 mmap 调试标签，
     wasm32 后端不支持；替换为 null（只影响调试标签）。
   生成物 `agent.wasm.c`。
4. **编译**：

   ```bash
   clang --target=wasm32-unknown-unknown -std=c99 -O0 -fno-builtin -w \
     -ferror-limit=150 -nostdlib -I<fakeinc> -include shim.c \
     -include agent_libc_protos.h -c agent.wasm.c -o agent.o
   ```

   `fakeinc/` 由 `make_fakeinc.py` 生成（stdio/errno/math/string/stdlib/
   sys/stat/sys/types/time/signal/poll/socket/uio/mman/dirent…），原型头
   从 agent 的 `src/cshim/uya_agent_libc_protos.h` **只读复制**到 build 树。
5. **链接**：`--no-entry --import-undefined --allow-undefined
   --export-memory`；先试 `--export=main --export=__main_argc_argv`，失败则
   `--export=main`，再失败则 `--export-all`。agent 的入口是
   `export fn main() i32`（无 argc/argv），与 P1 的 runtime 入口不同。
6. **node**：`harness.mjs` 校验魔数、打印导出表，调用入口，在第一次
   `uya_wasm_syscall` 时打印 syscall 号并主动收尾（不跑完整 agent）。

## 3. 真实报错分类（由 run.sh 调用 categorize.py 从日志原文刷新）

下表是**探索阶段的真实报错原文与数量**：首轮裸编译 59 条（`cc.first.log`），
补上 `wint_t` / Win32 helper 声明后剩 1 条 `__builtin_return_address`
（`cc.second.log`）；两轮合计 60 条，按类别列在下面。最终
`logs/cc.log` 为 **0 error**，链接/运行均通过。syscall helper 一栏为 0
正是因为 P1 的 shim 已经用 `UYA_TARGET_WINDOWS` 绕过了 `#error`。

<!-- ERRORS-BEGIN -->
| 类别 | 数量 | 报错原文（前 5 条） |
|---|---:|---|
| 头文件/typedef | 29 | `build/wasm-probe/uya-full/agent.wasm.c:18318:14: error: conflicting types for 'opendir'`<br>`build/wasm-probe/uya-full/agent.wasm.c:18319:17: error: conflicting types for 'readdir'`<br>`build/wasm-probe/uya-full/agent.wasm.c:18320:9: error: conflicting types for 'closedir'`<br>`build/wasm-probe/uya-full/agent.wasm.c:18639:18: error: unknown type name 'wint_t'`<br>`build/wasm-probe/uya-full/agent.wasm.c:18640:18: error: unknown type name 'wint_t'` |
| extern libc 符号 | 12 | `build/wasm-probe/uya-full/agent.wasm.c:227667:13: error: use of undeclared identifier 'wint_t'`<br>`build/wasm-probe/uya-full/agent.wasm.c:227667:20: error: use of undeclared identifier '_uya_ret'`<br>`build/wasm-probe/uya-full/agent.wasm.c:227668:20: error: use of undeclared identifier '_uya_ret'`<br>`build/wasm-probe/uya-full/agent.wasm.c:227672:9: error: use of undeclared identifier 'wint_t'`<br>`build/wasm-probe/uya-full/agent.wasm.c:227672:16: error: use of undeclared identifier '_uya_ret'` |
| syscall helper | 0 | — |
| @asm / SIMD | 4 | `build/wasm-probe/uya-full/agent.wasm.c:220464:17: error: unknown register name 'rax' in asm`<br>`build/wasm-probe/uya-full/agent.wasm.c:223103:17: error: unknown register name 'rax' in asm`<br>`build/wasm-probe/uya-full/agent.wasm.c:223119:17: error: unknown register name 'rax' in asm`<br>`build/wasm-probe/uya-full/agent.wasm.c:223163:17: error: unknown register name 'rax' in asm` |
| renderer/TUI | 10 | `build/wasm-probe/uya-full/agent.wasm.c:35318:46: error: call to undeclared function 'uya_win_envp'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:35323:26: error: call to undeclared function 'uya_win_prepare'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:35330:12: error: call to undeclared function 'uya_win_restore'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:35335:26: error: call to undeclared function 'uya_win_is_console'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:35345:23: error: call to undeclared function 'uya_win_read'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]` |
| 其他 | 5 | `build/wasm-probe/uya-full/agent.wasm.c:217462:45: error: call to undeclared function 'uya_windows_stat'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:218349:31: error: call to undeclared function 'uya_windows_host_opendir'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:218371:35: error: call to undeclared function 'uya_windows_host_readdir_fill'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:218394:28: error: call to undeclared function 'uya_windows_host_closedir'; ISO C99 and later do not support implicit function declarations [-Wimplicit-function-declaration]`<br>`build/wasm-probe/uya-full/agent.wasm.c:216489:37: error: Non-Emscripten WebAssembly hasn't implemented __builtin_return_address` |

合计 `error:` 行：60。完整原文见 `build/wasm-probe/uya-full/ERRORS_BY_CATEGORY.txt`。
<!-- ERRORS-END -->

## 4. 跑通一条 "hi" 请求所需的最小 syscall / extern 集合

参照 P1 `tools/wasm-probe/uya/FINDINGS.md` §3 的号表（Linux x86_64）。全部
经过 shim 里的 `uya_windows_syscall` → `env.uya_wasm_syscall(nr,a1..a6)` 一个
import；下面的集合按**第一条 hi 请求会真正走到**的顺序排列：

| 优先级 | syscall / extern | 号 | JS 侧最小语义 | 为什么 hi 请求需要它 |
|---|---|---:|---|---|
| P0 | `gettid`（实测入口第一个 syscall） | 186 | 返回一个正整数即可（如 1）；harness 当前返回 0 也能继续 | 启动期 `sys_gettid` 取线程 ID；不实现会在第一条就被 -ENOSYS 打断 |
| P0 | `write` | 1 | `fd=1/2` 写 stdout/stderr，返回 len | 启动横幅、提示、LLM 流式输出；P1 已验证这条路径 |
| P0 | `read` | 0 | `fd=0` 非阻塞读，无数据返回 `-EAGAIN` | TUI 输入泵；阻塞实现会让事件循环挂死 |
| P0 | `clock_gettime` / `gettimeofday` / `nanosleep` | 228 / 96 / 35 | 严格按**指针 ABI**：35 的两个参数都是 `TimeSpec*`；96 第二参可为 null 但仍要写回 `tv_usec` | 取消超时、节流、重试退避；Windows 桥曾因 ABI 错配静默挂死 |
| P0 | `socket` / `connect` / `send` / `recv` | 41 / 42 / 44 / 45 | AF_INET/TCP 映射到 JS net 或 WASI socket；`recv` 非阻塞返回 `-EAGAIN` | DeepSeek/OpenAI HTTPS 之外的纯 HTTP 探测；TLS 目前走 Uya 纯 C 实现，最终仍落到这些 fd |
| P0 | `poll` | 7 | 维护 fd→可读/可写位图，超时按 ms 计；**非 socket fd 不得无条件报就绪** | `src/rt/rtio.uya`、`rtloop.uya`、`net/httpc.uya` 的等待循环；Windows 桥的旧 bug 会 100% CPU 空转 |
| P0 | `openat` / `close` | 257 / 3 | 至少支持 `AT_FDCWD=-100`，`/etc/resolv.conf`、配置文件、session 目录 | 代理不用 `getaddrinfo`（NSS dlopen 在静态链接下不可用），自读 resolv.conf |
| P1 | `DNS`：`socket(AF_INET,SOCK_DGRAM)` + `sendto`/`recvfrom` + `read(/etc/resolv.conf)` | 41 / 44 / 45 / 0 | UDP 53 查询，解析 A/AAAA/CNAME，超时重试 | `src/net/httpc.uya:530,545` 的 `HC_RESOLV_PATH` 路径；没有它连域名都解析不了 |
| P1 | `getsockopt`（extern libc，非 syscall） | — | `SO_ERROR` / `SOL_SOCKET` 至少返回 0 | `src/rt/rtio.uya:316` 刻意绕开裸 syscall |
| P1 | `fstat`/`newfstatat`/`lseek`/`readlink` / `getcwd` | 5 / 262 / 8 / 89 / 79 | 只读元数据；wasm 里可用 JS fs shim | 配置发现、工作区探测、TLS 证书链 |
| P2 | `fork` / `execve` / `waitpid` / `setsid` | 57 / 59 / 61 / — | 先 stub：`fork` 返回 `-1`、`waitpid` 返回 `-1`；shell 工具与 MCP runner 会降级但不阻塞纯聊天 | wasm 无进程概念；`tools.uya`、`mcprun.uya`、`websrv.uya` 用到 |
| P2 | `setenv` / `sigaction` / `sigset` | — | stub 成 no-op / 0 | `extern "libc"` 原型头已声明，链接可以过但语义缺失 |
| P2 | `ioctl` / `isatty` / `tcgetattr` | 16 / — | TUI/PTY 魔数（TIOCGWINSZ=0x5413 等）先返回 -ENOTTY，渲染走 null UI 后端 | web 终端、TUI 自测；不影响 headless hi 请求 |
| P2 | `epoll_create1`/`ctl`/`wait` / `futex` | 291 / 233 / 232 / 202 | 可先映射到 poll 或返回 -ENOSYS（调用点有回退） | 事件泵的可选快路径 |

**不需要**的（本次确认不是阻塞点）：`getrandom`（agent src 与 stdlib 无命中）、
`dlopen`/`getaddrinfo`（代理刻意不用）、Win32 的 10 个 `uya_win_*` extern
（Windows 分支专用，wasm 侧由 shim 的 no-op 兜底）。

## 5. 剩余障碍与下一步（按优先级）

**已经证明的部分**：全量 C99 → wasm32 编链可行；魔数、导出表、入口调用、
第一次 syscall 全部实测通过。下面是「从能编到能跑 hi」的剩余工作：

1. **syscall 语义**：harness 现在在第一条 syscall 就停（nr=186）。先把
   §4 的 P0 集合（`gettid`、`write`、`read`、时钟三项、socket 四项、`poll`、
   `openat`/`close`）在 JS 侧实现，再让入口真正跑到 LLM 请求。
2. **DNS**：读 `/etc/resolv.conf` + UDP 53 原始查询是代理的硬路径，不能用
   `getaddrinfo` 顶替；需 JS 侧提供 fs + UDP 桥。
3. **extern libc 可达集合**：`-w` + `--import-undefined` 让未声明函数直接
   变成 wasm import，编译能过 ≠ 运行能对。实测入口已先调
   `uya_win_envp`/`uya_win_prepare`/`sigaction`；继续记录所有真正被调用的
   import 名，按 §4 表逐个补语义。
4. **非阻塞语义**：`poll`/`read` 的 EAGAIN 行为是 agent 事件循环的正确性
   前提；不能用「永远就绪 / 永远阻塞」的假实现。
5. **进程、PTY、TUI**：见 §4 P2；`"hi"` 的 headless 路径不需要它们。
6. **构建产物体积**：35 MB 单 TU / 17 MB wasm，编译约 17s（可接受）；若
   要进一步优化再评估 split-C，需先解决 Win32 桥在每 TU 重复定义的问题。
7. **stdlib 版本必须钉死**：用 `/home/winger/uya-agent/uya/bin/uya` 启动器，
   别用系统 uya；这是全量生成的硬前提，已在本脚本里固化。

## 6. 复现命令与失败约定

- 成功：`bash tools/wasm-probe/uya-full/run.sh` 末行 `wasm-uya-full-ok`；
  产物 `build/wasm-probe/uya-full/agent.wasm`，日志 `run.log`。
- 不成功：末行 `wasm-uya-full-partial`，失败原因写入
  `build/wasm-probe/uya-full/FAILURE.txt`，生成/编译/链接/运行各阶段原文
  分别保存在 `logs/*.log`，§3 的分类表由 `categorize.py` 从这些原文刷新。
