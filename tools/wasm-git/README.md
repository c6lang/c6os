# wasm32-linux git（NO_CURL）

`docs/wasm-linux-generic-design.md` 的 V1 要求 wasm guest 内能用 `git clone`。
在接 libcurl/openssl/子进程之前，本目录先把 **git 本身**用
`tools/wasm-linux` 的 musl wasm32 sysroot 静态编成 wasm32-linux 程序，交付
**无网络、无子进程**的最小切片：

- `git --version`
- `git init`
- `git add`
- `git -c user.name=x -c user.email=x@x commit -m init`
- `git rev-parse HEAD`

产物只导入 `linux.syscall` / `linux.get_thread_area`，在
`tools/wasm-linux/linux-host.mjs` 的宿主 VFS 上运行，不经过 WASI。

## 固定版本与许可

| 组件 | 版本 | 来源 / sha256 | 许可 |
|---|---|---|---|
| git | 2.55.0 | <https://www.kernel.org/pub/software/scm/git/git-2.55.0.tar.xz> `457fdb04dc8728e007d4688695e6912e6f680727920f2a40bf11eacc17505357` | GPL-2.0（tarball 内 `COPYING`） |
| zlib | 1.3.1 | <https://zlib.net/fossils/zlib-1.3.1.tar.gz> `9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23` | zlib license（tarball 内 `LICENSE`） |
| musl wasm32 sysroot | `tombl/musl` `637b0d2` | `tools/wasm-linux/build-musl.sh` 生成 | MIT（`sysroot/LICENSE.musl`） |

zlib 是必需的：git 每次写 object/pack 都要 deflate，git 没有无 zlib 的构建
选项。tombl/distro 的 git 2.55.0 配方（MIT 构建脚本）也同时静态链接
zlib/curl/openssl；这里只取 zlib。

构建脚本不运行任何 git 命令：源码用 kernel.org 的 release tarball，版本来自
tarball 里的 `version` 文件，`GIT-VERSION-GEN` 不需要 `git describe`。

## 构建

```sh
bash tools/wasm-git/build-git.sh
```

输出（都在 `.gitignore` 的 `build/` 下）：

```text
build/wasm-git/git.wasm        最终模块（导出 _start / __heap_base / memory）
build/wasm-git/src/            解压后的 git 源码（不改源码树）
build/wasm-git/zlib-src/       zlib 源码
build/wasm-git/zlib-lib/libz.a wasm32 静态 zlib
build/wasm-git/make.log        完整 make 日志（失败也保留）
build/wasm-git/git.stamp       缓存键（脚本/固定版本/sysroot/compat/工具链）
```

缺 sysroot 时会先调用 `tools/wasm-linux/build-musl.sh`；已有
`build/wasm-linux/sysroot` 时直接复用。重跑命中 stamp 即缓存命中，改脚本或
compat 会自动重建；`WASM_GIT_FORCE=1` 强制从头解压重建。

可覆盖的环境变量：

| 变量 | 作用 |
|---|---|
| `WASM_GIT_BUILD_DIR` | 输出/缓存根（默认 `build/wasm-git`） |
| `WASM_GIT_SYSROOT` | 显式指定 musl wasm32 sysroot（不再自动重建） |
| `WASM_LINUX_BUILD_DIR` | sysroot 的构建根（默认 `build/wasm-linux`） |
| `WASM_LINUX_COMPILER_RT` | wasm32 `libclang_rt.builtins*.a`（long double helper） |
| `WASM_LINUX_AR` | `llvm-ar` |
| `MUSL_CC` / `MUSL_LD` | clang / wasm-ld |
| `JOBS` | make 并行度 |
| `WASM_GIT_FORCE=1` | 忽略缓存重建 |

### 编译口径

git 的 Makefile 硬赋值 `CC`，所以脚本生成一个 `build/wasm-git/bin/wasm-git-cc`
wrapper，编译时补 `--target=wasm32 -matomics -mbulk-memory --sysroot=...`
以及 zlib 的 `-I`；链接时再补：

```text
-nostdlib -static -Wl,--no-entry -Wl,--export=_start
-Wl,--export=__heap_base -Wl,--stack-first -Wl,-z,stack-size=1048576
<crt1.o> <wasm-git-compat.o> <git 的目标文件/库> <compiler-rt> -lc
```

Makefile 变量（不改 git 源码）：

```sh
make CC=<wrapper> AR=llvm-ar git \
  uname_S=Linux NO_RUST=YesPlease NO_MMAP=YesPlease NO_REGEX=YesPlease \
  NO_POSIX_GOODIES=YesPlease NO_OPENSSL=YesPlease NO_CURL=YesPlease \
  NO_EXPAT=YesPlease NO_PERL=YesPlease NO_TCLTK=YesPlease \
  NO_PYTHON=YesPlease NO_GETTEXT=YesPlease NO_PTHREADS=YesPlease \
  NO_INSTALL_HARDLINKS=YesPlease INSTALL_SYMLINKS=YesPlease \
  LINK_FUZZ_PROGRAMS=
  COMPUTE_HEADER_DEPENDENCIES=no
```

- `COMPUTE_HEADER_DEPENDENCIES=no`：git 的 auto 探测会把 clang 判成支持
  `-MMD -MP`，于是在 `src/.depend/` 等目录里写依赖文件；并行 `make -j` 下
  这些目录偶尔没建好，出现 `error opening './.depend/xxx.o.d'`。本构建每次
  都从 tarball 全新解压，不需要增量依赖，直接关掉更稳。

- `NO_MMAP`：musl-wasm 没有 mmap；用 git 自带 `compat/mmap.c` 整读回退。
- `NO_REGEX`：musl 没有 `REG_STARTEND`；用 git 自带 `compat/regex/`。
- `NO_POSIX_GOODIES`：去掉 `setup.c` 的 `daemonize()`（唯一剩下的裸 fork 者之一）。
- `NO_PTHREADS`：宿主没有 clone/futex；这样 git 走自己的
  `dummy_pthread_*`，async helper 不再引用 `pthread_create`，也就不会链接
  musl wasm32 的 `__clone`（它需要可写的 `__tls_base` 和线程创建 syscall）。
  init/add/commit 本来都是单线程路径。
- `LINK_FUZZ_PROGRAMS=`：`config.mak.uname` 的 Linux 分支默认打开 fuzz
  targets，它们要 libFuzzer 和 wasm-ld 不接受的链接参数。

## 源码树外的 compat shim

musl 的 wasm32 端口**既不声明也不定义 fork()**。git 的 `run-command.c` /
`transport-helper.c` 仍然引用 fork()，所以：

- `compat/wasm-git-compat.h` 由 wrapper `-include` 进每个 git 编译单元，声明
  `pid_t fork(void)`（否则编译期就是
  `call to undeclared function 'fork'`）；
- `compat/wasm-git-compat.c` 链接在 libc.a 之前，提供
  `fork() -> -1, errno = ENOSYS` 的**失败**实现。

这不是“假装成功”：如果真走到子进程路径，git 会收到 ENOSYS 并报错。
`git init` / `git add` / `git commit` 本身不调用它。

第二个 shim 是 `__wasm_copy_siginfo(siginfo_t *)`。musl wasm32 的
`src/signal/wasm32/restore.c` 把它声明成 `linux.copy_siginfo` import，而
`tools/wasm-linux/linux-host.mjs` 只提供 `linux.syscall` /
`linux.get_thread_area`；git 链入 `sigaction()` 就会带上 restorer，导致
`git.wasm` 多出第三个 import，实例化时报
`LinkError: Import #2 "linux" "copy_siginfo": function import requires a callable`。
compat 对象里的本地强定义把 siginfo 清零并返回 0，同时提供 `__restore` /
`__restore_rt`，让最终模块只剩两个 `linux.*` import。宿主目前只 stub
`rt_sigaction`、不投递信号，init/add/commit 不依赖真实 siginfo 内容；若将来
宿主实现信号投递，应改为在宿主侧实现 `copy_siginfo` 并删掉本地 shim。

compat 对象还补了两个宿主 VFS 的 ABI 缺口：

- `pread()`：宿主没有 `pread64(67)`，而 git 的 `NO_MMAP` 回退
 （`compat/mmap.c` → `xpread`）要用它读 config/object。这里用宿主支持的
  `lseek + read` 实现，并恢复文件偏移与 errno——是真实读取，不是空操作。
- `chmod()` / `fchmod()`：宿主没有 `fchmodat(53)` / `fchmod(52)`，而
  `git init` 写 config 时要给 `.lock` 文件套回原 mode（`core.filemode`）。
  宿主 VFS 根本没有 guest 可见的 mode 位（`umask` 也是 stub），所以这里
  返回 0 表示“没有权限变更可做”，不是把一次真实失败伪装成功。若将来宿主
  引入 guest 权限模型，应实现这两个 syscall 并删掉 shim。

`git commit` 结束时 git 会尝试 `git maintenance run --auto`（可选的后台
维护子进程，见 `builtin/commit.c` → `prepare_auto_maintenance()` →
`run_command()`）。本切片没有任何子进程能力，所以 `check-git.mjs` 在临时
root 的 `$HOME/.gitconfig` 里设：

```ini
[maintenance]
	auto = false
```

然后仍然执行验收要求的原命令 `git -c user.name=x -c user.email=x@x commit -m init`。
若把 `maintenance.auto` 打开，会看到 fork stub 的 ENOSYS 报错——这是当前
wasm 边界的真实失败点，不是检查脚本在掩盖。

## 验收

```sh
node tools/wasm-git/check-git.mjs
```

检查脚本保证：

1. 缺 `build/wasm-git/git.wasm` 时先跑 `build-git.sh`
   （`WASM_GIT_SKIP_BUILD=1` 则直接失败）；
2. import 只允许 `linux.syscall` / `linux.get_thread_area`，导出必须有
   `_start` / `__heap_base` / memory，任何 `wasi_snapshot_preview1.*` 或
   `env.*` 都判失败；
3. 把导出的临时 root 本身当仓库（跑完删除）：root 里放一个空的 `/dev/null`
   （git 的 `sanitize_stdfds()` 启动时要打开），`$HOME/.gitconfig` 里设
   `maintenance.auto=false` 与 `safe.directory=*`（宿主 VFS 的 uid/gid 与
   guest euid 不一致）；依次跑 `git --version`、`git init`、写 `a.txt`、
   `git add a.txt`、commit、`git rev-parse HEAD`；
4. 从宿主角度的 `<tmp>/.git` 断言 HEAD/ref/commit object 真实存在，
   而不是只存在 guest 内存里。

仓库放在 guest `/` 而不是 `/work/repo` 是刻意的：当前宿主 VFS 会把
`opendir(".")` 解析到 `/`（与 `getcwd()` 不一致），所以嵌套 cwd 下的
`git status` / `git add .` 会看到根目录条目；放在 `/` 时这些相对读取与
工作树一致。这是宿主 VFS 的已知问题，本目录不改 `tools/wasm-linux/`。

成功输出（末行固定）：

```text
PASS: wasm-git version
PASS: wasm-git init/add/commit
```

单独看模块 import：

```sh
node -e "const fs=require('fs');const m=new WebAssembly.Module(fs.readFileSync('build/wasm-git/git.wasm'));console.log(WebAssembly.Module.imports(m))"
# => [ { module: 'linux', name: 'syscall', kind: 'function' },
#      { module: 'linux', name: 'get_thread_area', kind: 'function' } ]
```

## 当前边界（NO_CURL + 宿主 spawn 桥）

`git.wasm` 本身仍是纯 C、单进程、无 curl 的静态 git：

- 能做：init / add / commit / rev-parse / config / log（验收覆盖
  init/add/commit/rev-parse/log）；
- 不能做（模块自身）：clone / fetch / push / ls-remote、hook/editor/pager、
  任何子进程。fork 仍是 -1/ENOSYS 的诚实 stub。

§5 的 V1-V3 现在通过**显式开启的宿主进程桥**完成（`git.wasm` 的 import
仍只有两个 `linux.*`）：

- `tools/wasm-linux/linux-host.mjs` 的 opt-in syscall 1000：guest 传入
  `{argv,cwd,env,timeoutMs}` JSON，宿主用 `spawnSync` 运行 native 命令，
  `cwd`/绝对路径参数/路径型环境变量都被映射进 guest root，stdout 回填给
  guest，stderr 转发；默认关闭，必须传 `hostExec:{enabled:true,allow:[...]}`。
- `build/wasm-git/guest/host-exec.wasm` 是一个极小的 wasm guest，负责调用
  syscall 1000 并把子进程输出/退出码带回来。
- `tools/wasm-git/guest-run.mjs` 以子进程方式跑 guest，便于验收脚本精确捕获
  stdout/stderr。
- `check-bootstrap.mjs` 在**一个 guest root 会话**里让 guest 发起 clone 和
  make，再用 `git.wasm` 自己解析 HEAD —— 这是 §5 的 V1-V3 档位，**不是
  V4**：clone/build 的执行体是宿主 spawn 的 native 二进制。

本环境的 HTTPS 出网不可用（curl 与 native git 都在 GnuTLS 握手处超时，
走 `hysandbox-proxy` 也超时），所以 `check-bootstrap.mjs` 默认用
`git clone file://<workspace> /work/c6os` 从本地 c6os 仓库克隆；传
`--https` 才会尝试 GitHub HTTPS。两个入口都经同一宿主桥，仓库内容真实落在
guest FS 里。

已验证的验收命令：

```sh
bash tools/wasm-git/build-git.sh          # git.wasm + guest/host-exec.wasm
node tools/wasm-git/check-git.mjs         # PASS: version + init/add/commit
node tools/wasm-git/check-bootstrap.mjs   # V1+V2+V3 三行 PASS，exit 0
# 或 make check-wasm-git-bootstrap（同一脚本）
make check-wasm-secrets                   # PASS: no wasm secrets
```

`check-bootstrap.mjs` 的 V1 输出形如
`PASS: V1 clone from file:///... HEAD=<40-hex>`；V2 为
`PASS: V2 build (guest make -> native toolchain), 171821 byte c6os.wasm`，
V3 为单行 `PASS: V3 clone -> cd -> make -> check in one guest session
(host spawn bridge)`。`git.wasm` 自身 import 仍只有
`linux.syscall` / `linux.get_thread_area`。

## V4（纯 wasm）还缺什么

按依赖顺序：

1. **静态 libcurl + OpenSSL + zlib（wasm32-linux）** + git 侧去掉
   `NO_CURL`，让 `git-remote-https` 可在 guest 内运行；
2. **guest 内真正的进程模型**：`clone(220)` / `execve(221)` /
   `wait4(260)` / `pipe2(59)`、fd 继承与 exit status，或按
   tombl/distro 的 `run-command-posix-spawn.patch` 改 git；当前宿主桥只接
   普通 pipe，没有 PTY/终端分配、作业控制或信号投递，`ioctl` 仅有
   `TCGETS`/`TIOCGWINSZ`/`FIONREAD` stub，所以交互式程序（vim/top/带作业
   控制的 shell）仍不能在 wasm-linux 的 TTY 里跑；
3. **网络**：musl socket/connect/getaddrinfo + 宿主 net bridge（可复用
   `tools/ws-relay/`）；
4. **guest 内 make + 编译器也要 wasm 化**，否则只能停在 V3；
5. **持久块设备 + 配额**：当前 root 是宿主目录映射，够验收用，但不是 §5
   想要的持久 FS。

## 已知限制与排查

- `git init` 建 `.git`、`git add` 写 `.git/index`、commit 写 loose object 和
  ref，都落在宿主目录的真实文件上，check 会从宿主角验证。
- 宿主 VFS 未实现 `chmod`/`fchmod`/`linkat` 等 syscall；init/add/commit 的
  默认路径不调用它们。若启用 `core.sharedRepository` 或 hardlink 相关功能，
  预期会拿到 ENOSYS，需要先补宿主 VFS。
- 不构建 `git` 之外的 helper 程序（`git-upload-pack` 等）；
  `make git` 只链最终二进制，减少无谓的链接失败面。
- 编译失败时看 `build/wasm-git/make.log`；脚本已经打印首个
  `error:`/`undefined symbol` 和日志尾部。