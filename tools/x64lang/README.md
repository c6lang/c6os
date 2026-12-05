# x64lang `--linux-abi` 构建变体

在 x64lang 里新增一个 **wasm32 构建变体**：提升后的模块只导入**一条**函数

```
(import "linux" "syscall" (func (param i64 i64 i64 i64 i64 i64 i64) (result i64)))
```

即 `linux.syscall(nr, a1..a6) -> i64`，不再导入默认构建的 10 个 `env.__x64_host_*`。
号是 x86_64 Linux 号，失败返回 `-errno`，指针参数是 `x64_addr()/x64_check_range()`
之后的 **wasm 线性内存偏移**（不是 guest x64 地址，也不是宿主指针）。
默认构建（不带开关）保持原样：import 仍是 10 条 `env.__x64_host_*`，产物与基线**逐字节相同**。

## 交付内容

| 文件 | 说明 |
| --- | --- |
| `linux-abi-variant.patch` | 对 x64lang 基线 `72a8bb5` 的 unified diff（3 个文件，含 1 个新文件） |
| `README.md` | 本文件 |
| `/tmp/x64lang-abi/out/hello-linux-abi.wasm` | 真实产物（不在 c6os 仓库内），sha256 `c480fec9984bb071353afc571b110bc2e8def2c9d748bd682d4d55a97d93acdc` |

补丁改的是：

- `wasm/x64_runtime.c` —— 新增 `#ifdef X64_LINUX_ABI` 的单导入宿主层；
- `scripts/build-wasm.sh` —— 新增 `--linux-abi` 开关（只加 `-DX64_LINUX_ABI=1`，链接行不变）；
- `tests/linux_abi_host.mjs`（新文件）—— 只提供 `{linux:{syscall}}` 的最小 Node 宿主，同时断言 import 恰好一条。

## 应用到 x64lang

在 x64lang 仓库根目录（干净树，基线 `72a8bb5`）：

```sh
git apply --check <此目录>/linux-abi-variant.patch   # 先检查
git apply         <此目录>/linux-abi-variant.patch
```

补丁只动这三个文件，不碰 lift、IR 或默认宿主（`js/core.mjs`、`wasm/host-node.mjs` 均未改）。

## 构建与验证（在 x64lang clone 内）

```sh
./build.sh                                    # c6c 编 build/x64lang

mkdir -p build/fixtures
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/fixtures/hello.c -o build/fixtures/hello

./build/x64lang build/fixtures/hello -o build/hello.ll --stats
# x64lang: stats functions=1 instructions=8 syscalls=2 traps=0 ...

./scripts/build-wasm.sh --linux-abi build/fixtures/hello build/hello-linux-abi.wasm
node tests/linux_abi_host.mjs build/hello-linux-abi.wasm \
    --expect-exit 0 --expect-out tests/expected/hello.out
```

实测输出（本机 clang 19.1.4 / node v24.13.1）：

```
x64lang: stats functions=1 instructions=8 syscalls=2 traps=0 modules=1 relocs=0 exports=0 dispatcher=1
imports: 1 [{"module":"linux","name":"syscall","kind":"function"}]
ok: build/hello-linux-abi.wasm: the only import is the function linux.syscall
ok: build/hello-linux-abi.wasm: exit code 0 matches --expect-exit 0
ok: build/hello-linux-abi.wasm: stdout is byte-for-byte tests/expected/hello.out (27 bytes)
```

stdout 27 字节逐字节等于 `tests/expected/hello.out`：
`68656c6c6f2066726f6d206336207836342066726f6e74656e640a`。

### 导入的 C 声明

`wasm/x64_runtime.c` 里是 `nr + a1..a6` 共 7 个 `i64` 参数（需求草稿写的是 5 个寄存器）。
多留的两个寄存器是为了以后转发 `mmap(9)`/`munmap(11)` 这类 6 参数号时不必改 ABI；
运行时当前最多只用 `nr + 3` 个参数，宿主忽略多余的寄存器即可。

## 哪些号转发、哪些留本地

| 号 | 变体下的实现 |
| --- | --- |
| `0` read | `linux.syscall(0, fd, offset, count)`；先 `x64_check_range`，count 为 i64 |
| `1` write | `linux.syscall(1, fd, offset, count)`；`fd 2` 的诊断路径也走它 |
| `3` close | 直接转发 `3` |
| `39` getpid | 直接转发 `39` |
| `228` clock_gettime | 转发 `228`，只传**一个** 16 字节 timespec 偏移（宿主按 x64 布局 `{i64 sec, i64 nsec}` 写共享内存） |
| `60` / `231` exit / exit_group | 转发 guest 自己的号 + `status & 0xff`，随后 `__builtin_trap()` |
| `20` writev | 本地实现：逐 iovec 各发一次 `write(1, ...)`（不转发 20，iovec 数组是 guest 地址空间） |
| `12` brk / `9` mmap / `11` munmap | 保持本地实现（沙箱拥有地址布局，不转发） |
| `158` arch_prctl | 仍未实现，返回 `-ENOSYS`（与默认构建一致） |
| 其它 | `-ENOSYS` |

进程接口：变体下 `x64_init_stack()` 不再问宿主，固定 `argc = 1`、`argv[0] = "x64lang"`、
`envc = 0`（与 native reference 同形），因此 4 个 `__x64_host_argc/envc/arg/env` 在变体里既没声明也没引用。

## “默认构建不变”的证明命令

```sh
# 1) 默认构建的 import 仍是 10 条 env.__x64_host_*
./scripts/build-wasm.sh build/fixtures/hello build/hello-default.wasm
node -e 'const{readFileSync}=require("node:fs");
console.log(WebAssembly.Module.imports(
  new WebAssembly.Module(readFileSync("build/hello-default.wasm"))
).map(i=>i.module+"."+i.name).join(" "))'
# 期望（10 条，全部 env.）：
# env.__x64_host_fd_write env.__x64_host_exit env.__x64_host_argc env.__x64_host_envc
# env.__x64_host_env env.__x64_host_arg env.__x64_host_clock_gettime
# env.__x64_host_getpid env.__x64_host_fd_close env.__x64_host_fd_read

# 2) 与基线 72a8bb5 未打补丁的 runtime 构建产物逐字节相同
git show 72a8bb5:wasm/x64_runtime.c > /tmp/pristine_runtime.c
clang --target=wasm32 -O2 -Wno-override-module -nostdlib \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
  -Wl,--export=x64_runtime_abi -Wl,--export=x64_last_trap \
  -Wl,--export=x64_last_trap_module -Wl,--export=x64_last_trap_offset \
  -Wl,--export-if-defined=x64_program_abi -Wl,--export-if-defined=x64_mod_names \
  -Wl,--allow-undefined build/hello.ll /tmp/pristine_runtime.c -o /tmp/pristine.wasm
sha256sum build/hello-default.wasm /tmp/pristine.wasm
# 实测两个都是 3afada6be587e910215a8e5eaf5ad9b030d5abf4429ace6c64c265a54fbfb259
# （逐字节相同；绝对哈希只在本机同一 clang 下有参考意义）

# 3) 变体里没有任何 __x64_host_ 引用（预处理后计数为 0）
clang --target=wasm32 -E -DX64_LINUX_ABI=1 wasm/x64_runtime.c | grep -c __x64_host_   # 0

# 4) 全量门不变
./tests/run.sh          # 末行 PASS: x64lang M4
# 实测：227 ok, 1 skip, exit 0（本 clone 的基线计数；默认路径 leg 全绿）
```

## 已知缺口

- **argv/env 固定**：`argc=1`、`argv[0]="x64lang"`、无 envp；变体没有进程接口（宿主侧也就无法注入参数）。
- **writev 不转发** `20`：拆成逐 iovec 的 `write`；语义对 guest 可见但不是一个内核 writev。
- **brk/mmap/munmap 不转发**：仍由 runtime 在沙箱窗口内本地实现；`arch_prctl` 仍 `-ENOSYS`。
- **只覆盖 hello 子集**：示例宿主 `tests/linux_abi_host.mjs` 只实现 `write(1)`、`exit(60)`、`exit_group(231)`，其余号返回 `-38`，所以 `read/close/getpid/clock_gettime` 的宿主侧行为没有被真实跑到（runtime 侧的 228 单缓冲契约已实现，但 hello 不调用）。
- **诊断依赖 fd 2 的 write**：`__x64_bad_addr/__x64_trap/__x64_smc` 和进程预算失败的报错走 `write(2, ...)`；宿主不实现就会静默失败（之后仍以对应 status 退出/抛错）。
- **退出必须由宿主抛哨兵展开**：桥返回后落到 `__builtin_trap()`（宿主看到 wasm trap），这是有意为之的“宿主没接住”报错。
- **未接进 `tests/run.sh`**：为保持默认门（227 ok / 1 skip，PASS: x64lang M4）与基线一致，变体验证是独立命令；要进 CI 只需在 run.sh 里再加一条 leg。

## X4d 真实进程运行时补丁（`x4d-process.patch`）

`x4d-process.patch` 是 **X4d 真实进程模型**在 x64lang 侧的完整 diff，基线为
`/tmp/x64lang-wasmopt5`（已包含 `--linux-abi` 变体的树），目标为
`/tmp/c6os-x4d/x64lang-w2c`；只改两个文件：

- `wasm/x64_runtime.c` —— `CLONE=56`、`FORK=57`、`VFORK=58`、`EXECVE=59`、
  `WAIT4=61` 以及 `X64_NR_MODULE_RUN=0x434F5301`；`-DX64_ENABLE_FORK` 时新增
  7 个 `env.__x64_host_*` 导入（`fork`/`wait4`/`execve`/`argc`/`envc`/`arg`/`env`），
  `sys_execve()` 把 argv/envp 拷进 `g_exec_buf`（绝对 wasm 地址），
  `sys_wait4()` 把 status 写回翻译后的 guest 指针，`sys_clone()` 拒绝
  `CLONE_VM`/非空 child stack 并把普通 fork 路由到 `__x64_host_fork()`。
  `-DX64_ENABLE_FORK` 是编译期开关，默认构建不受影响。
- `wasm/x64_mmu.c` —— 保留既有 opt-in 软件 MMU COW 核心
  （`x64_mmu_fork`、`X64_PTE_COW`、4 KiB 首写页拷贝、`g_stats.cow_copies`，
  编译条件 `-DX64_SOFT_MMU=1`），并新增 `x64_mmu_reserve()` /
  `x64_mmu_bytes_used()`，供宿主在 MMU bump 分配器里为每个进程的 Asyncify
  stack 预留私有内存。最终页面路径用的是非 soft-MMU 窗口 lift，所以 fork
  由 adapter 的整块线性内存快照实现（见 `web/x64-alpine/web/adapter.mjs`
  的 `_snapshotProcess`/`_restoreSnapshot`）。

应用到 x64lang 基线（只用于复现 X4d 构建，不在本仓库编译）：

```sh
git apply --check tools/x64lang/x4d-process.patch
git apply         tools/x64lang/x4d-process.patch
```

补丁只覆盖 `wasm/x64_runtime.c` 与 `wasm/x64_mmu.c`；BusyBox 源码侧的
`APPLET(ls)`/`exitcmd→_exit` 改动见
`tools/wasm-linux/busybox-patches/x4d-ash-fork.patch`。

## X4e 路径类系统调用补丁（`x4d-path-syscalls.patch`）

`x4d-path-syscalls.patch` 是 **X4e 路径类转发**在 x64lang 侧的增量 diff，基线
与 `x4d-process.patch` 相同（`/tmp/x64lang-wasmopt5`），但应在
`x4d-process.patch` **之后**应用（两者是同一基线上的补丁系列）。只改
`wasm/x64_runtime.c`，新增 17 个显式 case：

```
17 pread64, 80 chdir, 81 fchdir, 82 rename, 87 unlink, 88 symlink,
90 chmod, 91 fchmod, 95 umask, 137 statfs, 138 fstatfs, 263 unlinkat,
264 renameat, 266 symlinkat, 268 fchmodat, 316 renameat2, 332 statx
```

每个路径参数都经 `sys_path_len()`（逐字节 `x64_addr()`）再 `x64_check_range()`，
随后转成 wasm 线性内存偏移；`statfs`（120 B）与 `statx`（256 B）的输出结构走
`x64_out_ptr()`/`x64_out_ok()`，与 `stat`/`newfstatat` 相同。指针未翻译的号
不会被放行，未知号仍由 `__x64_syscall()` 默认返回 `-ENOSYS`。

```sh
git apply --check tools/x64lang/x4d-process.patch
git apply         tools/x64lang/x4d-process.patch
git apply --check tools/x64lang/x4d-path-syscalls.patch
git apply         tools/x64lang/x4d-path-syscalls.patch
```

X4e 合成验证见仓库 `tests/x4d/fixtures/path-syscalls.c` 与
`tests/x4d/test-path-syscalls.mjs`：fixture 逐个发出上述 17 个号，宿主断言
路径字符串/输出缓冲区都已按线性内存偏移翻译（至少覆盖 unlink、chdir、statx、
pread64）。

## 软 MMU 性能补丁（`soft-mmu-perf.patch`）

`soft-mmu-perf.patch` 是**软 MMU 优化路径 1-6** 的合并 diff（2026-12-04/05），
配套说明见 `soft-mmu-perf-notes.md`。它**不是**上游 `0e7770b` 的独立 diff：
基线 `/tmp/x64lang-pad` 已包含页面客户机必需的修复——

- PANDN 操作数顺序（`src/x64/lower/sse.c6`，`~dst & src`）；
- `wasm/x64_runtime.c` 的未知 ioctl 参数转发 + `ppoll(271)`/`mkdir(83)`/
  `utimensat(280)` 转发；
- 软 MMU 栈窗口 4 KiB pad（`src/x64/lift.c6`，`STACK_SIZE + LF_STACK_PAD`）；
- W2c 的 1024 组内联 L1 + 2 MiB block L2 + C 4-way TLB/COW 基础。

补丁内容（15 个源文件）：

| 项 | 内容 |
| --- | --- |
| item 1 | 按需窗口（`X64_PTE_DEMAND` marker）+ per-pid plain 快路径；frames 3092→0/3，线性内存 −13.1 MB，`_start` 1.13→0.99 ms |
| item 2 | 4096 组内联 L1 + epoch 标签 + O(1) flush；wide 18.45→14.83 ns，L2 命中 934k→4.9k，ctx switch 5.9→0.4 µs |
| item 3 | 2 幂软 MMU 窗口 + 窗口内 guard 页（只改 soft-MMU 窗口表，默认产物不变） |
| item 4 | 2 MiB huge chunk entry、split-on-write、huge-aware fork/range；mprotect 32 MiB 121→9 µs，fork 74→14.4 µs |
| item 5 | per-leaf present/writable/COW bitsets；fork −9%，但 PTE 模式 mprotect +23~36%（已记录回归） |
| item 6 | COW 每页/块失效替代全 pid flush；fork-32MiB 82.5→75.9 µs |
| boundary | 仅测试：MMU 私有状态不可达/不可别名（6 阶段矩阵 + 10,886 页扫描） |

门禁：`tests/mmu_sw.sh` **1104 ok / 0 fail**；默认（非 soft-MMU）产物
`sha256sum -c` **102/102**；`tests/run.sh` 570 ok/1 skip/20 个既有 FAIL（集合
逐字节一致）。未达项（item 5 的 PTE mprotect 回归、item 4 的 fork ~5 µs 目标、
COW 3.5–4 µs/页等）在 `soft-mmu-perf-notes.md` §7 中如实列出。

应用与重建（在 x64lang clone 内，基线为上述 `/tmp/x64lang-pad` 状态）：

```sh
rsync -a /tmp/x64lang-pad/ work/ && cd work
# 补丁头是绝对树路径（/tmp/x64lang-pad/…），因此 strip 3 层：
patch -p3 < <repo>/tools/x64lang/soft-mmu-perf.patch
C6C=/media/winger/_dde_data/superc/c6c/build/c6c ./build.sh
./tests/mmu_sw.sh          # 1104 ok
sha256sum -c tests/expected/default-artifacts.sha256   # 102/102
```

补丁大小 322414 B，sha256 `e2b1d2ba…f1b07d0d`，15 文件 / 110 hunks；
在 pristine `/tmp/x64lang-pad` 上 `patch -p3 --dry-run` 0 fail/0 fuzz，实际
应用后逐字节复现最终树。

页面两个客户机的 lift/link 配方见 `docs/x64lang-soft-mmu-page.md`（BusyBox
`--lift-all --soft-mmu` + `X64_LINUX_ABI=1 X64_ENABLE_FORK=1 X64_SOFT_MMU=1`；
agent `--soft-mmu` + `X64_LINUX_ABI=1 X64_SOFT_MMU=1` + 编译期 argv 头）。

## 构建速度：`build-guest-fast.sh`（增量 + 并行拆分）

提升后的 IR 很大（shell ~103 MB、agent ~1.16 GB），单发 `clang -Oz big.ll …` 每次都把
整份 IR 的 `-O` 流水线重跑一遍。`build-guest-fast.sh` 把它拆成可缓存的阶段：

```sh
# 只改了 wasm/x64_runtime.c 之后的重建：缓存命中，只重编小 C + 重链
tools/x64lang/build-guest-fast.sh --ir uya-agent-hostargv.ll --out uya-agent.wasm \
    --agent --opt O1 --split 16 --jobs 8 --runtime-dir <tree>/wasm --gzip
```

实测（44 核 / 62 GB，详见 `docs/x64lang-build-speed.md`）：agent 冷构建
**708 s / 整树峰值 27 GB**（单发同工作量约 49 CPU-min），改 runtime 后重链
**4.5 s**（`--no-post-opt`，含 gzip 11.4 s）/ **46.7 s**（默认，含 37 s 的
post-link `wasm-opt`）；shell `-O1` 比 `-Oz` 只大 1.07 % 却快 42 s。

两个容易踩的点：

- clang 对 wasm 目标在链接后会补一段 `wasm-opt <out> -O<level> -o <out>`（`-O0`
  没有）。脚本默认复现它，因此**缓存路径的产物与单发 `clang -O1` 逐字节相同**
  （sha256 `e17a82e4…`）；漏掉它会多出 ~44 KB name section、代码大约 +7 %。
- 逐字节比较要求**输出文件名相同**：`wasm-ld` 会把输出名写进 name 段。

另外提供 `mtime.py`（本机没有 `/usr/bin/time`，它报单进程与整树峰值 RSS）。

## 从 Docker 镜像构建 guest：`tools/x64-docker-guest.mjs`

镜像引用（docker.io/ghcr / `docker://` / `/v2/...` manifest URL）或 `--rootfs` /
`--image-tar` → 选入口 ELF（`readelf` 校验 ELF64/x86-64，拒绝 `PT_INTERP` 动态 ELF 与
stripped 二进制）→ `fix-start-sym.py` → `x64lang --lift-all --soft-mmu` →
`build-guest-fast.sh` → `guest.wasm`（可 `--gzip`），并可把同一 rootfs 打成页面可上传的
`.c6img.gz`（`--firmware`）。同一入口 ELF 的修符号产物放在稳定路径，第二次构建直接命中
对象缓存（跳过 IR 的 `-Oz` 编译）。

```sh
# 入口必须是静态且未 strip 的 ELF（官方 busybox/alpine 不满足，见 docs）
node tools/x64-docker-guest.mjs ghcr.io/org/static-app:tag --exe /usr/bin/app \
    --out guest.wasm --gzip --firmware guest.c6img.gz
node tools/x64-docker-guest.mjs --rootfs /tmp/bb-rootfs --exe /bin/busybox
node tools/x64-docker-guest.test.mjs     # 端到端断言（adapter 里真跑 echo / --list）
```

用法、静态限制（官方 busybox/alpine 二进制要么动态要么 stripped）、实测计时与页面上传
的配合见 `docs/x64lang-docker-guest.md`。

## 信号引擎补丁（`signal-engine.patch`）

设计见 `docs/x64lang-signal-engine-design.md`。运行时侧（本补丁）负责“真正投递”：
`__x64_syscall()` 是唯一的投递点，每个系统调用边界向宿主问一个“pending 且未被
block”的信号，然后

- `SIG_IGN` / 默认忽略集（`CHLD/CONT/URG/WINCH`）→ 吞掉后继续；
- `SIG_DFL` → 以 `128 + sig` 结束（`SIGKILL`、`SIGSTOP` 无条件走这条；本模型没有
  stop，`SIGSTOP` 文档化为按终止处理）；
- handler → 在 guest 栈上按 x86-64 内核布局生成 `rt_sigframe`（`pretcode`、
  `ucontext`（含完整 `sigcontext`）、`siginfo`、`sigset_t`），经 `@__x64_call` 以
  `%rdi=sig %rsi=&siginfo %rdx=&ucontext` 进入 handler，并施加 action 的 mask（除
  `SA_NODEFER` 外再加被投递信号本身）。handler 的 `ret` 弹出的是 `SA_RESTORER`
  给的 restorer 地址，没有 `SA_RESTORER` 时是运行时的 trampoline 标记
  `0x0600f000`：两者都不执行，由运行时在其返回后完成 rt_sigreturn 的工作（恢复
  `gpr/%rip/%rsp/%rflags` 与 blocked mask），被中断的代码从系统调用之后继续。

`rt_sigreturn(15)` 也是真实 case：从 `%rsp - 8`（内核给 restorer 的约定）恢复
同一份上下文；只接受运行时自己压入、且尚未消费的帧，其它一律 `-EINVAL`（不假装）。

中断语义：`read/write/poll/ppoll/nanosleep/clock_nanosleep/wait4/connect/accept/
recvfrom/recvmsg/pause/rt_sigsuspend/futex` 在入口和出口都是投递点；投递过 handler
且 action 没有 `SA_RESTART` 时返回 `-EINTR`，有 `SA_RESTART` 则重试该系统调用
（上限 8 次）。`poll/ppoll`（`0` = 超时）和 `nanosleep`（`0` = 睡满）只在“正常完成”
时改写为 `-EINTR`；`read/write` 保留宿主真正返回的结果，宿主要打断阻塞读时自己
返回 `-EINTR`（页面 adapter 的 wake 路径，见设计文档 §3）。

### 宿主导入契约

`X64_LINUX_ABI` 构建新增四条 `env.__x64_host_signal_*`（全是 i64，JS 侧必须返回
`BigInt`）：

```c
i64 __x64_host_signal_take(void);              /* 0 = 无，否则 1..64；取走即清除 */
i64 __x64_host_signal_info(i64 sig, i64 kind); /* 0 handler,1 flags,2 restorer,3 mask */
i64 __x64_host_signal_pending(void);           /* pending & !blocked，不清除 */
i64 __x64_host_signal_blocked(void);           /* 当前 blocked mask */
```

adapter 应把它们接到内核的 `wasm_proc_sig_take/action/pending/blocked`（先选当前
slot）。同时本补丁把 `rt_sigaction(13)`、`rt_sigprocmask(14)`、`kill(62)`、
`tkill(200)`、`tgkill(234)`、`pause(34)`、`rt_sigsuspend(130)` 加进
`linux.syscall` 白名单（指针参数照旧先 `x64_check_range` / `x64_out_ptr` 再转成线性
内存偏移），让内核继续独占 disposition 与 mask 的所有权。`rt_sigreturn(15)` 由运行时
自己回答；`sigaltstack(131)` 保持 `-ENOSYS`（没有真实消费者就不假装）。

### 构建

```sh
# 1) 打补丁（参照树：/tmp/argv-env/x64lang）
cd /tmp/argv-env && patch -p1 < .../tools/x64lang/patches/signal-engine.patch
# 2) 重建 guest：唯一变化是这四条 import，页面 guest 的构建命令不变
sh tools/x64lang/build-guest-fast.sh \
    --ir busybox-argv.ll --out busybox-sh-uya.wasm \
    --opt Oz --split auto --jobs 8 --asyncify \
    --runtime-dir /tmp/argv-env/x64lang/wasm --wait
# 3) 等价的一次性命令（与 build-shell.sh 相同，只是 runtime 换成打过补丁的）
clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
    -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
    -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 -DX64_ENABLE_FORK=1 -DX64_SOFT_MMU=1 \
    busybox-argv.ll <runtime>/x64_runtime.c <runtime>/x64_mmu.c -o guest.wasm
```

没有信号时只多一次 i64 import 调用（`take()` 返回 0），其它路径逐指令不变；
`-DX64_SIG_ENGINE` 未定义时（默认构建、原 native reference）文件行为与补丁前一致，
只有 `X64_LINUX_ABI`（页面）和显式 `-DX64_SIG_ENGINE=1`（native 测试）启用。

### 测试

```sh
# native reference（同一份 lifted guest，x86-64 宿主直接跑）
X64LANG_RT=/tmp/argv-env/x64lang sh tools/x64lang/tests/signal-engine/run.sh
# wasm32（生产 import 形状 + Node stub 宿主）
X64LANG_RT=/tmp/argv-env/x64lang sh tools/x64lang/tests/signal-engine/run-wasm.sh
```

`run.sh` 里 `t_sig` 覆盖 ignore、`SA_RESTORER` handler、运行时 trampoline、block/
unblock、显式 `rt_sigreturn`、`SIG_DFL` 终止（退出码 130）；`t_sig_restart` 覆盖
`-EINTR`、`SA_RESTART` 重试、宿主自己返回 `-EINTR` 的情形。`run-wasm.sh` 用同一份
guest 在 wasm32 上跑同样的断言，并核对 import 形状正好是
`linux.syscall` + 四条 `env.__x64_host_signal_*`。

### 已知偏差

- 没有 stop：`SIGSTOP/SIGTSTP` 的 `SIG_DFL` 按终止处理（`128+sig`），job control 留给
  tty 宿主。
- `siginfo.si_pid/si_uid` 恒为 0、`si_code = SI_KERNEL`：导入契约没有发送者信息。
- 帧里保存的 `%rip` 是“最近一个已知 guest 地址”（块首或返回地址）。lifted 模型里
  系统调用之后是内联继续执行，不依赖这个值；恢复用它只是为了 ucontext 自洽。
- handler 里自己发 `rt_sigreturn(15)`：上下文会恢复、帧标记为已消费，但 lifted 的
  `ret` 之后仍会走帧检查。支持路径是“restorer/trampoline 作为返回地址”，此时运行时
  在 handler 返回后做恢复（即 trampoline 语义）。

## SMP（线程）补丁（`smp-threads.patch`）

里程碑 1 的实现说明与全部语义、数字、Track B 前提见 `docs/x64lang-smp.md`。
一句话：`-DX64_SMP=1` 时运行时把 `clone(CLONE_VM|CLONE_THREAD|CLONE_SIGHAND)`
变成**同一地址空间里的任务**，用 Asyncify（`asyncify_start_unwind/start_rewind`）
在**单个宿主线程**上按 N 个模拟 vCPU 轮转调度；`futex(202)` 支持
`WAIT/WAIT_BITSET/WAKE/WAKE_BITSET/REQUEUE/CMP_REQUEUE` + `PRIVATE/CLOCK_REALTIME`，
`exit`/`exit_group`、`gettid`/`set_tid_address`、`sched_yield`、`sched_get/setaffinity`、
`getcpu`、`set/get_robust_list`、`tkill`/`tgkill` 都是真实现。N 默认 4，
`env.__x64_host_smp()` 返回 `(ncpu << 8) | flags`。

补丁顺序：`signal-engine.patch` 之后（补丁对 signal-engine 树的
`wasm/x64_runtime.c` 生成，`-p1`）。

```sh
cd /tmp/sig-verify/base && patch -p1 < .../tools/x64lang/patches/smp-threads.patch
# SMP guest：只多 -DX64_SMP=1 与一个 asyncify import
sh tools/x64lang/build-guest-fast.sh --ir busybox-tty-layout.ll --out bb-smp.wasm \
    --opt Oz --split auto --jobs 8 --asyncify --smp \
    --runtime-dir /tmp/sig-verify/base/x64lang/wasm --wait
# 测试（自带 Node 协作调度宿主，不碰页面 adapter）
X64LANG=/tmp/x64lang-final/x64lang/build/x64lang \
X64LANG_RT=/tmp/sig-verify/base/x64lang sh tools/x64lang/tests/smp/run.sh
```

`-DX64_SMP` 未定义时整块代码不参与编译：同一份 IR 用补丁前/补丁后的 runtime
构建出的 wasm **逐字节相同**（`t_pipe.ll`，`-DX64_LINUX_ABI=1 -DX64_SOFT_MMU=1
-DX64_ENABLE_FORK=1` + `wasm-opt -O2 --asyncify`，sha256 两边都是
`a07467d00611ca6fb1a2a585bfb037297341693912035b978fe7a29864cd0725`），所以页面
guest 不需要重建；要跑线程的 guest 才加 `--smp`。

宿主要多答四条 import（全是 i64，JS 返回 `BigInt`）：

```c
i64 __x64_host_smp(void);                     /* (ncpu << 8) | 1 */
i64 __x64_host_switch(i64 why);               /* start_unwind / stop_rewind */
i64 __x64_host_now_ns(void);                  /* 单调纳秒 */
i64 __x64_host_fd_ready(i64 fd, i64 events);  /* 非阻塞探活 */
```

另有 `env.__x64_host_switch` 必须进 `--asyncify` 的 import 列表
（`build-guest-fast.sh --smp` 已加）。页面 adapter 的接入形状（
`web/x64-alpine/web/adapter.mjs`：接受四条 import，并在
`_runProcessInner` 里跑 `pick → prep → start_rewind → _start()` 循环）见
`docs/x64lang-smp.md` §7；默认页面 guest 不 import 它们，因此现状不受影响。
