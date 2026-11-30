# wasm32-linux L0：musl sysroot + 最小 `linux.syscall` 宿主

本目录落地 `docs/wasm-linux-generic-design.md` 的 **L0**：把通用 Linux C
源码用 **musl 的 wasm32 端口**静态编到 `wasm32`，在一个 Node 最小宿主里
通过 **`linux.syscall`** 运行，输出：

```
hello wasm32-linux
```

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

## 明确不做 / 后续

- **静态程序 only**：无动态链接、无 `dlopen`、无 `fork` COW、无真实信号；
  只支持有源码、可静态链接的程序。
- 本轮**不接 c6os**。下一步（L1）在 c6os 侧新增
  `linux_syscall_wasm(nr, a1..a6)`（或宿主 shim）把 `linux.syscall` 的
  asm-generic 号/结构翻译到现有 `lx_syscall_wasm`，先覆盖
  write/exit/get_args/brk/clock，再按 L2 矩阵扩。
- `Makefile` 本轮未改；L0 的手工验收命令就是
  `node tools/wasm-linux/check-hello.mjs`，之后可加
  `check-wasm-linux-hello` 目标。
- 不 vendor Linux 内核，也不提交 sysroot / wasm 二进制；两者都在
  `build/` 下按需生成。