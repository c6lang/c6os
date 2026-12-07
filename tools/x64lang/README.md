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

并行度：脚本的锁按**构建 key**（IR 内容 sha256 + salt `CLANG_ID|OPT|DEFS|PROFILE|SPLIT`）
分片，与对象/拆分缓存同一个 key（`$CACHE/.build-<ir-sha>-<salt>.lock`），不再是一把全局
`$CACHE/.build.lock`。因此两个不同 guest 可以同时构建，各自的 `opt` / `llvm-split` /
`clang` 阶段真正并行：

```sh
# 不同 --ir、不同 --out、同一 --cache-dir：两份 IR 的编译阶段并行
tools/x64lang/build-guest-fast.sh --ir busybox.ll --out bb.wasm \
    --opt O1 --split 8 --jobs 8 --cache-dir /tmp/xc --wait &
tools/x64lang/build-guest-fast.sh --ir uya-agent-hostargv.ll --out agent.wasm \
    --agent --opt O1 --split 16 --jobs 8 --cache-dir /tmp/xc --wait &
wait
```

同一份 IR + 同一 salt（同 `--opt`/`--split`/profile/clang）的两个调用仍然串行：后到者
在 `--wait` 下等锁，然后命中 `split-$IR_SHA-$SALT/.ok`；`--force` 则在锁内重编。

代价是内存要自己算：旧全局锁挡的是峰值 RSS 而不是并发正确性，现在并发 N 个大链接会把
峰值乘 N（实测 415 MB 的 IR 在 `--split 16 --jobs 16` 下同时跑 16 个 clang），同时起
多个 guest 时把并发 `--jobs` 之和压到机器内存允许的范围。

另外提供 `mtime.py`（本机没有 `/usr/bin/time`，它报单进程与整树峰值 RSS）。

## 从 Docker 镜像构建 guest：`tools/x64-docker-guest.mjs`

镜像引用（docker.io/ghcr / `docker://` / `/v2/...` manifest URL）或 `--rootfs` /
`--image-tar` → 选入口 ELF（`readelf` 校验 ELF64/x86-64，拒绝 `PT_INTERP` 动态 ELF；
**完全 stripped 的静态 ELF 接受**）→ `fix-start-sym.py`（stripped 则跳过，原样复制到
稳定路径）→ `x64lang --lift-all --soft-mmu` → `build-guest-fast.sh` → `guest.wasm`
（可 `--gzip`），并可把同一 rootfs 打成页面可上传的 `.c6img.gz`（`--firmware`，硬链接
条目只存一份字节）。同一入口 ELF 的修符号产物放在稳定路径，第二次构建直接命中对象缓存
（跳过 IR 的 `-Oz` 编译）。

```sh
# 静态、未 strip：原路径
node tools/x64-docker-guest.mjs ghcr.io/org/static-app:tag --exe /usr/bin/app \
    --out guest.wasm --gzip --firmware guest.c6img.gz
# 静态、完全 stripped（无 .symtab/.dynsym）：需要带 stripped-entry.patch 的 x64lang
node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc --exe /bin/busybox \
    --out guest.wasm --gzip --firmware guest.c6img.gz
node tools/x64-docker-guest.mjs --rootfs /tmp/bb-rootfs --exe /bin/busybox
node tools/x64-docker-guest.test.mjs     # 端到端断言（adapter 里真跑 echo / --list）
```

动态镜像（`PT_INTERP`）仍被拒绝；静态 stripped 只要求编译器带
`stripped-entry.patch`（入口合成）和 `lift-opcode-gaps.patch`（官方 uclibc busybox 的
MOVNTI 等编码；未建模的 x87 浮点函数按 `--lift-all` 跳过并在调用时 trap）。用法、
静态限制、实测计时与页面上传的配合见 `docs/x64lang-docker-guest.md`。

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

## stripped 静态 ELF 合成补丁（`stripped-entry.patch`）

一句话：模块**完全没有 `.symtab`**（官方 `busybox:1.36.1-musl/-uclibc` 这类静态、
strip 过的镜像）时，不再以 `ELF has neither .symtab nor .dynsym` 拒绝，而是从代码
本身合成闭集 lift 需要的函数入口。有 `.symtab` 的镜像每条既有路径、每条既有诊断
**逐字节不变**（唯一例外是"无符号直接调用目标"的 callseed 规则，见下）。

补丁 1 616 行，sha256 `a8d5f6c9a6913214e8fccc21e602a753003c038a886bbdd43e641c30af932db9`，
12 个文件：

| 文件 | 改动 |
| --- | --- |
| `src/x64/elf.c6` | `Elf.has_symtab`；没有符号表不再算解析错误（0 个符号） |
| `src/x64/lift/discover.c6` | `lf_synth_seed`/`lf_synth_bounds`/`lf_bound_linear`：合成入口、直接调用、地址物化、数据表函数指针；`0f c6`（shufps）的 `--lift-all` 跳过 |
| `src/x64/lift/{driver,initfini,plt,scan}.c6` | 常量与各 seed 点接线；stripped 的数据表指针扫描 |
| `src/x64/lift/tests.c6`、`tests/run.sh`、`tests/fixtures/callseed*.c` | 新增 legs：有符号目标不合成、无符号直接调用目标合成且逐地址唯一、无终止指令的种子在 cap 处停下 |
| `src/x64/link/{deps,synth}.c6` | 顺带记录的无版本库名别名（`libc.so` ↔ `libc.musl-x86_64.so.1`） |

合成规则（细节见补丁注释与 `docs/x64lang-docker-guest.md` §3）：

- 种子：`e_entry`、`DT_INIT`/`DT_FINI`、`.init_array`/`.fini_array` 槽位、
  IFUNC resolver、物化成立即数的地址、数据表里的函数指针，以及无符号的直接调用
  目标。符号路径（`lf_entry_at`/`lf_entry_inside`）先跑，有符号的目标不会走到合成。
- 大小不猜：`lf_synth_bounds` 用与"零长度符号"同一条线性解码走到第一个支配全部
  已见分支目标的终止指令；上界取最近的下一个 `STT_FUNC`、所在可执行段末尾、
  `LF_SEED_CAP_BYTES = 8192`、`LF_SEED_CAP_INSNS = 2048` 的最小值。条件分支只有
  落在 `LF_SYNTH_NEAR_MAX = 4096` 内才算函数内冷块，更远按尾转移处理。
- 种子必须在可执行段、不能是 `.plt` stub；函数以 `sub_<16hex>` 注册，之后走普通
  可达集机制，没有第二套解码/发射路径。
- 失败是有界诊断：解不出指令、跑出段、cap 内没有终止指令、种子落在镜像外，都带
  地址与 cap 报错，不会静默造一个大小。冷块边界猜错时运行期 reason-4/8 trap。

应用与重建（在本仓库记录的 `/tmp/x64lang-final` 树状态上）：

```sh
cd <x64lang 树>
patch -p1 --dry-run < <repo>/tools/x64lang/patches/stripped-entry.patch
patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/stripped-entry.patch
# 官方 stripped 镜像还要第二个补丁：
patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/lift-opcode-gaps.patch
C6C=/path/to/c6c ./build.sh
./tests/run.sh
```

`--no-backup-if-mismatch` 是必要的：`stripped-entry.patch` 在 `src/x64/elf.c6` 上
带 fuzz 应用，GNU patch 默认会留下 `src/x64/elf.c6.orig` 备份文件（不是源码，
不要提交）。两个补丁都只 `patch -p1`，不需要 git。

门禁（2026-12-06，本机 44 核；baseline 用打补丁前的二进制）：

- `./tests/run.sh`：baseline exit 1、**570 ok / 1 skip / 21 FAIL**；打补丁后
  exit 1、**573 ok / 1 skip / 7 FAIL**。7 个 FAIL 全部是 baseline 失败集合的成员
  （`unit tests: decode/machine/lower/lift`、`m3 cache`），**新增失败 0**；14 个
  baseline FAIL 是"错误信息缺函数名"一类 leg，被本补丁的诊断改进顺带修好。
- 未 strip 的 `callseed`、`hello` fixtures：补丁前后 `.ll` **逐字节相同**。
- stripped busybox（335 592 B 的已 strip 静态件）：exit 0，
  `functions=1220 instructions=154217 syscalls=252 traps=8`，IR 198 996 206 B，
  与补丁作者记录的参考 IR 逐字节相同；打补丁前同一文件 exit 1。
- **官方 `busybox:1.36.1-uclibc`（1 145 088 B）还需要下一节的
  `lift-opcode-gaps.patch`**：它的 `memset` 含 MOVNTI、浮点 printf 路径含未建模的
  x87 形式，否则整体 lift 仍会在第一条这样的指令处停下。

已知边界：合成是启发式（冷块 4 KiB / cap 8 KiB·2048 指令）；符号表存在但 0 个
`FUNC` 仍按 `ESTRIPPED` 拒绝（不做猜测）；x87 浮点运算不在模型里，由下一节的
`--lift-all` skip 分类覆盖，调用时 trap。

## 解码缺口补丁（`lift-opcode-gaps.patch`）

官方 `busybox:1.36.1-uclibc` 的 `/bin/busybox` 是 uclibc 的 x87 构建：只加
`stripped-entry.patch` 时整体 lift 会依次停在 `memset` 的 MOVNTI、浮点 printf 的
x87 形式、SSE2 移位组……这是**第二条**补丁（105 054 B，sha256
`289d81822509b433ced9f43231e670a42b23f27423ba8fc875a9b22d063222bc`，18 个文件），
它由 `diff -ruN` 生成，只叠在 `stripped-entry.patch` 之上；两者共享 3 个文件
（`src/x64/lift/discover.c6`、`src/x64/lift/driver.c6`、`tests/run.sh`）但 hunks
互不相交，「原始树 → `stripped-entry.patch` → 本补丁」这条链在仓库自己那份
`stripped-entry.patch` 上重放得到与本补丁来源完全相同的树，并重建出逐字节相同的
`build/x64lang`。

按镜像撞到的顺序：

| 编码 | 处理 |
| --- | --- |
| `0f c3` MOVNTI r/m32\|r/m64, r32\|r64 | **实现**：non-temporal store 就是普通 store（无 flags、无对齐规则、无 16 位形式）；`66`、mod=3、LOCK 按 #UD 拒绝。走既有 `M_MOV` 的 `store volatile ..., align 1` |
| `db f0+i` FCOMI / `df f0+i` FCOMIP | **实现**：fucomi/fucomip 的 EFLAGS 比较，唯一差别是 QNaN 也置 IE；x87 差分测试逐字节钉住这一位 |
| `f5` CMC | **实现**：反转 CF，其余不动（REX 前缀被消耗忽略） |
| `66 0f 71/72/73` SSE2 立即数移位组 | **实现**全部方向（`psrlw/psraw/psllw`、`psrld/psrad/pslld`、`psrlq/psrldq/psllq/pslldq`）；计数 ≥ lane 宽度时整组移出，不按宽度取模 |
| 需要 80 位算术 / 浮点内存转换的 x87 形式 | **`--lift-all` 跳过**：整个函数记 `; skipped ... x87 FP (unmodelled)`，报告的是拒绝编码的地址（不是函数起点）；入口函数永不跳过；只接受解码器的 OPCODE 错误，LOCK 形式仍是硬错误 |
| 未实现的 SSE FP 算术族 | **`--lift-all` 跳过**：`SSE FP arithmetic (unmodelled)`；只有真的带 `66/f2/f3` 强制前缀时才分类，LOCK/畸形拼写保持硬错误 |

跳过的函数仍按普通函数注册，调用到它就得到 reason-4/8 trap；报告里的
`skipped=<n>` 和每行 `; skipped <name> at 0x... (<feature>)` 说明 guest 缺什么。
`traps` 计数不包含跳过函数，它们根本没有函数体被发射。

测试随补丁走：`tests/fixtures/movnti.c`（6 条 raw `.byte` 探针 × native /
lifted-native / wasm32 精确比对）、`x87gap.c`（两类 skip + 调用跳过体的 reason-4
trap + 入口必须硬错）、`x87lock.c`（LOCK 化的 SSE 形式不得被分类）、`sse.c` 新增
59 条移位记录、`jcc.c` 的 CMC 记录，全部与 native 逐字节比较；`tests/run.sh` 增加
对应的 legs。

门禁（同一台机器，baseline 是**只**带 `stripped-entry.patch` 的树）：

- `./tests/run.sh`：**598 ok / 1 skip / 7 FAIL**（`M1/M2 511 ok / M3 85 / M4 2`），
  FAIL 集合与 stripped-entry baseline（573 ok / 7 FAIL）**set-identical**，**新增失败
  0**；+25 ok 全部来自新 legs。1 skip 是既有的 `dlopen has no native reference`。
- 未受影响的 fixtures（`hello`、`callseed`、`fences`、`sumloop`）：补丁前后 `.ll`
  逐字节相同、stats 相同。
- 真实 `busybox:1.36.1-uclibc`（1 145 088 B）：
  ```sh
  build/x64lang /path/to/busybox --lift-all --soft-mmu -o busybox.ll --stats
  # exit 0; IR 435 428 134 B
  # functions=3808 instructions=318738 syscalls=219 traps=6 dispatcher=56174 skipped=10
  ```
  10 个跳过函数：4 个未建模 x87 浮点（uclibc 的 dtoa/printf 家族，
  0x4d2cbf…0x4d8be1）、4 个打包 SSE FP 算术（`0f 5d`/`0f 5f` 的 `minps`/`maxps`，
  0x41f37a…0x44d34b）、2 个既有 CPU-feature 类（`SSE SHUFPS`、`SSSE3/SSE4
  0f 3a`）；每行都给出拒绝编码的地址。`echo`、`--list`、`sh`、`ls` 等非浮点 applet
  不受影响，浮点格式化（`printf %f`、`seq 1.5` 一类）调用到它们时是 reason-4 trap。
  这就是这个补丁的诚实边界。

应用顺序（在 `stripped-entry.patch` 之后）：

```sh
cd <x64lang 树>
patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/stripped-entry.patch
patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/lift-opcode-gaps.patch
C6C=/path/to/c6c ./build.sh
./tests/run.sh
```

## 动态镜像运行期补丁（`tls-tcb` / `loader-seed-musl-dso-list` / `dyn-fnpointer-seed` / `native-argv0`）

这四个补丁是一组，让 **动态镜像**（`PT_INTERP` + `DT_NEEDED`，实测输入 =
`alpine:3.22` 的 `/bin/busybox` + `libc.musl-x86_64.so.1`）在 x64lang 里从
"boot 停在 guest 打印之前"走到"guest 打印输出"。基线 = `51efc9f`，四个补丁在
它上面都干净应用，串联后的树与产生它们的树逐文件相同。

| 补丁 | 修的东西 | 失败点（修之前） |
| --- | --- | --- |
| `tls-tcb.patch` | 没有任何模块带 `PT_TLS` 时也建 TCB、写 `%fs:0` 自指 | `x64lang: bad guest address 0x0 width 8`，pc `libc+0x4151c`（`__init_ssp` 里 `%fs:0` 为 0） |
| `loader-seed-musl-dso-list.patch` | 发布真实 ld.so 会写的那一个 loader 数据字（musl 的待初始化 dso 表） | 同一个诊断，pc `libc+0x37c86`（`mov (%r14),%rbx`，`[libc+0xa4f08]=0`） |
| `dyn-fnpointer-seed.patch` | 动态镜像从 `R_X86_64_RELATIVE` / `DT_RELR` 槽播种函数入口（`applet_main[]` 一类） | `x64lang: guest trap at 0x10073805 reason 4 (unknown control-flow target)` |
| `native-argv0.patch` | native 参考实现的 `argv[0]` 加一个编译期覆盖（默认仍是 `x64lang`，产物不变） | `x64lang: applet not found`（guest 自己的诊断，因为 argv[0] 被固定成 `x64lang`） |

应用顺序（四者不改同一段代码，顺序只决定先看到哪个阻塞）：

```sh
cd <x64lang 树，51efc9f>
for p in tls-tcb loader-seed-musl-dso-list native-argv0 dyn-fnpointer-seed; do
    patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/$p.patch
done
C6C=/path/to/c6c ./build.sh
```

验收（native 参考实现，本机实测）：

```sh
build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
    --lift-all --backend=ir --stats -o /tmp/dynrt/bb4-plain.ll
# functions=4192 instructions=273117 syscalls=504 traps=294 modules=2
# relocs=1541 exports=1663 dispatcher=57305   （IR 185 725 755 B）

clang -O2 -Wno-override-module -fno-builtin -nostdlib -static \
      -Wl,-e,x64_native_entry -DX64_ARGV0='"busybox"' \
      /tmp/dynrt/bb4-plain.ll wasm/x64_runtime.c -o /tmp/dynrt/busybox4
/tmp/dynrt/busybox4 echo hello          # hello，rc=0
/tmp/dynrt/busybox4 --list              # 304 行，与真 ld.so 的运行逐字节相同（但写在 fd 2）
/tmp/dynrt/busybox4 sh -c 'echo hi'     # hi，随后 reason-4 trap（rc=132）
/tmp/dynrt/busybox4 df -h               # 仍是 libc mbsrtowcs 里的 null 访问（rc=134）
```

- `relocs` 1540 → 1541 就是 `loader-seed` 那一行（`libc+0xa4f08 ← libc+0xa4800`）；
  `functions`/`dispatcher` 涨 2.2/2.9 倍是 `dyn-fnpointer-seed` 的必然结果
  （1058 个 RELR 槽里 462 个是 `.text` 地址，`applet_main[]` 一项一个 applet）。
- 四个补丁都**不改静态镜像产物**：`tls-tcb` 的 TCB-only 布局只对整动态程序打开，
  `native-argv0` 的默认值不变，`loader-seed` 只对 musl 命名的 libc/loader 模块
  生效，`dyn-fnpointer-seed` 只对 `ET_DYN` 生效。
- 剩下的三条功能缺口（`df -h`、`sh -c` 的退出路径、`--list`/`printf` 的 fd）与
  定位见 `docs/x64lang-dynamic-linking.md` §5.4；补丁的完整推理、gdb 证据和
  "不做什么"的边界见同一文档 §5.1–§5.3。

## 直出后端补丁（`direct-statfs-ptr`）

上面四个补丁属于 **IR + clang** 那条路（`--backend=ir`）。x64lang 的**默认**
后端是 `src/x64/wasm/` 的 x86-64 → wasm32 直出编码器（无 clang / opt /
wasm-ld），它走的是另一条产物链，所以静态镜像的直出实测只发现了一个缺口：

| 补丁 | 修的东西 | 失败点（修之前） |
| --- | --- | --- |
| `direct-statfs-ptr.patch` | `x64.wasm.module` 的 `WM_SYS_PTR` 补 `statfs`/`fstatfs` 三行（137 的 path + buf，138 的 buf），把这两个系统调用的 guest 指针翻译成线性偏移 | 不是 trap 而是**错误答案**：按 ABI 严格写的宿主在写 `struct statfs` 时越界，`"offset" is outside of buffer bounds`（guest 栈地址 `0x7fffff0805a0` 被当偏移用） |

应用（同前，`-p1`，基线 `51efc9f`）：

```sh
cd <x64lang 树>
patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/direct-statfs-ptr.patch
C6C=/path/to/c6c ./build.sh
```

验收（静态 busybox，全程 `PATH` 里没有 `clang`）：

```sh
PATH=/usr/bin:/bin build/x64lang /tmp/bb/busybox -o /tmp/dynrt/bb-direct.wasm \
     --soft-mmu --stats
# stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216
#   bytes=43040512 structured=2751 dispatcher=1165 reachable=3916 plan=3932
#   direct_functions=3916 direct_insns=273379 unsupported_insns=0
# stats coverage=82 opcodes
# stats soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424

PATH=/usr/bin:/bin build/x64lang /tmp/bb/busybox -o /tmp/dynrt/bb-echo.wasm \
     --soft-mmu --argv busybox,echo,hello
node tests/direct_host.mjs /tmp/dynrt/bb-echo.wasm --expect-exit 0 --save-out /tmp/dynrt/echo.out
# hello
```

- 补丁**不改静态/动态 IR 产物**：它只动直出后端的系统调用指针表，`--backend=ir`
  的字节一个不变。
- 直出后端今天只吃单模块静态程序；动态镜像（`--lib`/`--rtld`）还是 D3，
  见 `docs/x64lang-dynamic-linking.md` §12。
