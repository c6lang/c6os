# BusyBox 1.38.0 on wasm32-linux（L2-2 说明）

本文补充 `docs/wasm-linux-generic-design.md` 的 **L2**（单进程 POSIX 程序）
在 BusyBox 上的落地。`README.md` 由集成者统一维护，这里只记录本构建特有的
事实、证据和边界。

## 结果

- 源码：BusyBox **1.38.0**（Alpine edge 的 `1.38.0-r8` 同源上游 tarball），
  sha256 `34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2`。
  **不使用** `build/wasm-alpine/busybox-1.38.0/`（那棵树被 WASI 补丁改过）。
- 工具链：`build/wasm-linux/sysroot/`（tombl/musl wasm32，见 `build-musl.sh`）
  + host clang 19 / `wasm-ld`。
- 产物：`build/wasm-linux/busybox.wasm`，**215680 bytes**（`build/` 已忽略，
  不入库）。
- 导入面（`WebAssembly.Module.imports`）：

  ```
  [ { module: 'linux', name: 'syscall', kind: 'function' },
    { module: 'linux', name: 'get_thread_area', kind: 'function' } ]
  ```

  没有 `wasi_snapshot_preview1.*`，没有 `env.*`。
- 导出：`memory`、`_start`、`__heap_base`。

```sh
bash tools/wasm-linux/build-busybox.sh     # 构建（缓存命中则直接报告大小）
node tools/wasm-linux/check-busybox.mjs    # 末行 PASS: wasm-linux busybox
```

`check-busybox.mjs` 实际跑：

- `busybox echo hi` → stdout 恰好 `hi\n`、退出码 0；
- `busybox --list` → 退出码 0，包含下节全部 21 个 applet。

两者在 L0 宿主（`linux-host.mjs`）里都**只用到 write/exit 启动路径**，
不依赖 VFS；即使宿主还没有 `openat/read`，`echo`/`--list` 也必须通过。

`check-busybox.mjs` 还会在 `check-fs.mjs` 存在时，用一次性宿主 root
（含 `hello.txt`）额外跑 `busybox cat /hello.txt`、`busybox ls /`、
`busybox grep hi /hello.txt`；这组是**可选**的：宿主 VFS 未就绪只打
`SKIP`，不判失败。本树里三者都通过。

## 配置（`allnoconfig` + 逐项 sed）

Settings：

- `CONFIG_BUSYBOX=y`（多合一入口，`--list` 用）
- `CONFIG_STATIC=y`、`CONFIG_LFS=y`
- `CONFIG_SH_IS_NONE=y`（`SH_IS_ASH/HUSH` 是 Kconfig choice，必须替换而不是
  追加；残留 `# CONFIG_SH_IS_NONE is not set` 会让 `oldconfig` 报
  “inconsistent choice state”）
- `CONFIG_NOMMU` 保持 off

Applet（21 个，均不需要 fork/exec）：

```
echo cat ls grep sed awk wc head tail true false printf uname stat
cut sort tr mkdir rm touch pwd
```

`oldconfig` 用 `yes '' | make oldconfig` 回答全部默认值。这个 BusyBox 版本的
Kconfig（Linux 2.6 时代）在 `oldconfig` 下会重新问所有符号，不喂输入会
EOF 退出。

## 链接

`busybox.wasm` 是 BusyBox 自己的 `make` 最终链接产物：

- 生成的 `zcc` wrapper 在链接模式追加 `-nostdlib -static`、
  `sysroot/lib/crt1.o`、`busybox-compat/wasm-compat.o`、
  compiler-rt builtins、`-lc`，以及
  `-Wl,--no-entry --export=_start --export=__heap_base
  --stack-first -z stack-size=1048576`；
- 编译模式只加 `--target=wasm32 -matomics -mbulk-memory --sysroot`；
- `scripts/trylink` 的每个 `$CC` 探测（linker flag / lib 探测）都走同一
  wrapper，所以 `make` 的退出码就是模块链接的退出码；
- `SKIP_STRIP=y`：`llvm-strip -s` 不适合 wasm，产物即
  `busybox_unstripped`；`AR=llvm-ar` 打包 `lib.a`。

### compiler-rt builtins 依赖

musl wasm32 的 `long double` 是 **128 位**，`vfprintf.o` / `floatscan.o` /
`cexpl.o` 等会引用 `__addtf3`、`__extenddftf2`、`__trunctfdf2` 一类软浮点
builtins。host LLVM 19 不带 wasm32 builtins，所以静态链接 BusyBox（即使
applet 列表里没有 libm 程序）需要一份 `libclang_rt.builtins*.a`。

`build-busybox.sh` 的搜索顺序（`WASM_LINUX_COMPILER_RT` 可覆盖）：

1. `MUSL_CC --print-resource-dir` 下的 `lib/wasm32-*/libclang_rt.builtins*.a`；
2. `WASI_SDK_PATH`（若设置）中的 wasm32 builtins；
3. `<repo>/build/wasm-alpine/toolchain/wasi-sdk/` 里 wasi-sdk 29 的
   `lib/clang/*/lib/wasm32-unknown-wasip1/libclang_rt.builtins*.a`
   （`tools/wasm-alpine/build.sh` 的缓存产物）；
4. `/usr/lib/llvm-*/lib/clang/*/lib/wasm32-*/...`。

用的只是 compiler-rt 的 freestanding builtin，**不引入 wasi-libc**：链接
对象里没有任何 WASI 导入，最终 imports 只有 `linux.*` 可证。若都没有，
脚本会报出明确的 `WASM_LINUX_COMPILER_RT` 指引；这不是网络构建的一部分。

## 为什么需要 `busybox-compat/`（没有 WASI 补丁）

musl 的 wasm32 端口刻意没有进程/mmap 能力，BusyBox 1.38.0 的原版源码有两处
无法直接编/链：

1. `libbb/xfuncs_printf.c` 无条件编译 `mmap_read()`/`mmap_anon()`，但
   `<sys/mman.h>` 在 `__wasm__` 下隐藏 `PROT_*`/`MAP_*`，且 `libc.a` 的
   `mmap.o` 是空成员。`wasm-compat.h` 用 `-include` 补上常量，并把
   `mmap/munmap` 映射成 `calloc` + `pread` 的等价实现（大文件读入仍是
   堆内存，不是真 mmap）；
2. `libbb` 的 `xfork()` 总引用 `fork()`，`awk` 总引用 `system()/popen()`；
   这些符号在 wasm32 libc 里为空，强行拉 `popen.o → posix_spawn.o →
   clone.o` 会碰到静态链接不支持的 wasm TLS global（`__tls_base`）。
   `wasm-compat.c` 提供返回 `ENOSYS` 的 `fork/vfork/system/popen/pclose`
   stub——L4 的 spawn 桥之前，单进程就是边界。

注意：

- 这些 shim **不新增任何 import**，guest 仍只发 `linux.syscall`；
- `-include` 只对 C/汇编预处理单元生效，`.S` 单元在 wrapper 里单独走
  `--target=wasm32` 直通（BusyBox 的 `libbb/Kbuild` 无条件列出 x86-64 SHA
  汇编，靠源码里的 `#if defined(__x86_64__)` 变空，不能把 C 头塞进汇编）；
- 没有改 BusyBox 源码，没有用 WASI 补丁；每次构建都从 pin 的 tarball 重新
  解压到 `build/wasm-linux/busybox-src/`。

## 环境变量 / 缓存

- `WASM_LINUX_BUILD_DIR`：输出根（默认 `<repo>/build/wasm-linux`）；
- `WASM_LINUX_BUSYBOX_TARBALL`：指定已下载的 1.38.0 tarball；
- `WASM_LINUX_COMPILER_RT`：wasm32 builtins archive；
- `WASM_LINUX_AR`：`llvm-ar`；
- `MUSL_CC` / `MUSL_LD` / `HOSTCC` / `JOBS`：工具链与并行度；
- `WASM_LINUX_BUSYBOX_FORCE=1`：删除产物和 stamp，重新解压+编译；
- `WASM_LINUX_BUSYBOX_SKIP_BUILD=1`（check 脚本）：缺产物时直接失败而不构建。

缓存 key 是 `build/wasm-linux/busybox.stamp`，覆盖脚本自身、tarball、
sysroot 的 `libc.a`/`crt1.o`、compat 两个文件、builtins 和工具链版本。
`make.log`（`build/wasm-linux/make.log`）在成功和失败时都保留；失败会打印
第一条 `error:` 和日志尾部。

## 已验证 / 边界

已跑通：

```
bash tools/wasm-linux/build-busybox.sh          # 215680 bytes，make.log 无 error
node tools/wasm-linux/check-busybox.mjs         # PASS: wasm-linux busybox
node tools/wasm-linux/check-hello.mjs           # PASS: wasm-linux hello
node tools/wasm-linux/check-c6os-hello.mjs      # PASS: wasm-linux c6os hello
make check-wasm-secrets                         # PASS: no wasm secrets
```

未覆盖/风险：

- **ash 不在本构建**（`SH_IS_NONE`，L4）；`busybox sh` 会报 applet not found。
  因此管道/子进程/重定向等 shell 语义留给 L4。
- 文件类 applet（`cat`/`ls`/`grep` 文件参数等）依赖宿主 VFS；宿主没有
  `openat/read/statx/getdents64` 时这些 applet 会在运行时失败。构建与
  `echo`/`--list` 不受影响；`check-busybox.mjs` 的可选 fs 组会因
  `check-fs.mjs` 缺失或 VFS 未就绪而报 `SKIP`（L2-1 的宿主 VFS 是独立改动）。
- `CONFIG_INCLUDE_SUSv2` 保持 off（allnoconfig 默认），所以 `head -1` /
  `tail -1` 这种旧式数字选项不可用；用 `head -n 1` / `tail -n 1` 即可。
- 已顺手抽测的非必需 applet：`printf`/`uname`/`pwd`/`wc`/`head -n`/
  `tail -n`/`cut`/`sort`/`sed`/`awk`/`grep`/`stat`/`mkdir`/`touch`/`rm` 在
  当前宿主上均退出 0；`false` 按语义返回 1。
- `awk` 的 `system()`/管道重定向、`print | cmd` 在 `ENOSYS` stub 下会报错；
  普通 `awk '{print}'`、`sed`、`grep` 等纯内存路径不受影响。
- mmap 是 `calloc+pread` 模拟：功能等价于“整文件读入”，但没有写时共享、
  没有 `MAP_FIXED`/文件映射语义；大文件会占 guest 堆。
- `ls`/`stat` 的终端宽度、颜色等 `ioctl` 相关行为取决于宿主实现，与本构建
  无关。
- `docs/wasm-linux-generic-design.md` 里的
  `make check-wasm-linux-busybox` 目标**未加**：本轮约定不改 `Makefile`，
  由集成者接 `node tools/wasm-linux/check-busybox.mjs` 即可。