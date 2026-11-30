# Alpine edge BusyBox 1.38.0 → wasm32-wasip1

把 **Alpine edge 的 BusyBox 1.38.0 源码**（Alpine 包版本 `1.38.0-r8`）用
**wasi-sdk 29.0** 重编成 WASI Preview 1（`wasm32-wasip1`）用户态 PoC：一个
带 `ash` 和 fork-free 子集 applet 的 `busybox.wasm`，可在 Node 的 `node:wasi`
里直接运行。

> **这不是一个完整的 Alpine 发行版。** 没有 `apk`、没有 Alpine 的 `/etc` 与包
> 数据库、没有内核/网络/进程模型；也不是把 Alpine 的 x86_64 ELF 当 wasm 跑。
> 这里只有 BusyBox 单二进制的源码级重编，加上
> [breeze833/busybox-wasi](https://github.com/breeze833/busybox-wasi) 的 WASI
> Preview 1 补丁与 shim。版本、补丁和校验和都写死在本目录。

产物路径：**`build/wasm-alpine/busybox.wasm`**（约 365 KiB；`build/` 已
`.gitignore`，二进制不入库，由 `build.sh` 生成）。

## 支持 / 不支持

### 支持（已实测）

- `sh` / `ash`：变量、`for`/`while`/`if`/`case`、函数、算术、命令替换
  `$(...)`、**管道 `|`**、`;` 顺序执行。
- 单条命令的重定向：`<`、`>`、`>>`、`2>&1`；`redirect write` 和
  `redirect read` 在 `check.mjs` 里分两次调用验证。
- 文本处理：`awk`、`sed`、`grep`/`egrep`/`fgrep`、`sort`、`uniq`、`cut`、
  `tr`、`head`、`tail`、`wc`、`tee`、`cat`、`fold`、`paste`、`comm`、`cmp`、
  `diff`、`tac`、`xxd`、`hexdump`、`bc`、`dc`、`expr`、`seq`、
  `md5sum`/`sha1sum`/`sha256sum`、`cksum`、`crc32`。
- 文件与目录：`ls`、`cp`、`mv`、`rm`、`mkdir`、`rmdir`、`touch`、
  `readlink`、`realpath`、`stat`、`du`、`find`、`xargs`、`tar`、`gzip`/
  `gunzip`、`mktemp`、`unlink`、`basename`、`dirname`、`pwd`、`printenv`、
  `uname`、`which`、`nproc`。
- 其它：`echo`、`printf`、`true`、`false`、`date`、`sleep`、`yes`、`stty`
  （内存中的伪 termios）、`test`/`[`、`env`、`read`、`export`、`set`、
  `unset`、`eval`、`type`。
- 宿主辅助（busybox-wasi 扩展，不是上游 applet）：`host_echo`、`time`。

`tools/wasm-alpine/check.mjs` 至少验证：`echo hi`、`sh -c 'echo hi | grep hi'`、
`sh -c 'printf "b\na\n" | sort'`、`awk '{ print $2 }'`、`sed 's/foo/bar/'`、
一次重定向写 + 一次重定向读、以及文件参数的 `sed`。

### 不支持（刻意的边界）

- **没有 fork/exec**：未知命令、外部二进制、`./script`（无 shebang 时）都会
  失败；没有后台作业/作业控制。
- **没有真正的 signal**：wasm 里没有可投递的 POSIX signal。`applet-interrupt`
  补丁用的是宿主协作计数器；本目录的 Node runner 没有接 tty 的 `^C` 注入。
- **管道是顺序 + 全缓冲的**：每一级先跑完并把输出缓存在内存里再跑下一级；无
  SIGPIPE/背压。所以 `yes | head` 这类无界生产者不会结束，有限输入才可靠。
- **重定向的已知限制**：把重定向和后续命令放进同一个 `sh -c`（例如
  `echo hi > out.txt; cat out.txt`）时，vendored busybox-wasi 的宿主 fd
  保存/恢复路径可能让后续命令继续写进文件。`check.mjs` 因此把“写文件”和
  “读文件”拆成两次 runner 调用测试。
- **没有网络 applet**：`wget`/`httpd` 虽然被编进模块，但 `__host_sock_*`
  在 runner 里全部返回 `-1`，实际不可用；`ping` 未编译。
- **没有用户/权限/包管理**：`passwd`、`su`、`login`、`mount`、`cron`
  等未启用；`chown` 之类是空 stub。
- **只有 cwd 是 preopen**：guest 只能看到 `run.mjs` 调用时的当前目录；
  不要依赖宿主机绝对路径。`cd` 受 WASI preview1 限制，行为不等同 Linux。
- Node runner 面向脚本；没有为交互式 ash 配置 raw tty，行编辑能力不作为本
  PoC 的验收项。

## 目录

```
tools/wasm-alpine/
├── build.sh                 # 固定版本/校验和的构建入口
├── run.mjs                  # Node WASI runner（薄入口）
├── check.mjs                # 验收（缺产物时会先 build）
├── bin/cli.js               # 从 busybox-wasi 适配的 Node host + 入口
├── configs/wasi_defconfig   # BusyBox 配置（来自 busybox-wasi）
├── patches/*.patch          # ash fork-free / host pipe / host builtin 等补丁
├── src/host.js              # in-memory pipe + env import bridge（busybox-wasi）
├── src/shim/                # wasi_compat.h、wasistubs.c、ppoll.c、rt.c、musl-compat
├── LICENSE.busybox-wasi     # busybox-wasi 的 GPL-2.0 文本
└── README.md
```

## 构建

依赖：`bash`、`tar`、`bzip2`、`make`、`patch`、`perl`、`sha256sum`（或
`shasum`/`openssl`）、宿主 `gcc`；需要下载时还要 `curl`。可选
[`wasm-opt`](https://github.com/WebAssembly/binaryen)（存在时会做 `-O2`）。

```bash
bash tools/wasm-alpine/build.sh
```

- **wasi-sdk**：默认 29.0。若 `WASI_SDK_PATH` 指向可用的 wasi-sdk（存在
  `bin/clang`）就直接使用；否则下载
  `wasi-sdk-29.0-x86_64-linux.tar.gz` 到
  `build/wasm-alpine/toolchain/`，校验 SHA-256 后解压为
  `build/wasm-alpine/toolchain/wasi-sdk/`（已存在则复用）。
- **BusyBox**：下载 `busybox-1.38.0.tar.bz2` 到 `build/wasm-alpine/`，
  校验 SHA-256；每次构建都重新解压、打补丁，避免上次的半成品混进来。
- 编译 BusyBox 对象 → 编译 `src/shim/*.c` → 用 `wasm-ld` 链接
  `build/wasm-alpine/busybox.wasm`。
- 所有阶段失败都会打印 `ERROR: wasm-alpine build failed during stage: ...`；
  BusyBox 编译失败时还会打印 `make.log` 的尾部。

离线构建：

```bash
export WASI_SDK_PATH=/opt/wasi-sdk-29.0
# 可选：预先把 busybox-1.38.0.tar.bz2 放到 build/wasm-alpine/
bash tools/wasm-alpine/build.sh
```

## 运行

```bash
node tools/wasm-alpine/run.mjs echo hi
node tools/wasm-alpine/run.mjs sh -c 'echo hi | grep hi'
node tools/wasm-alpine/run.mjs sh -c 'printf "b\na\n" | sort'
node tools/wasm-alpine/run.mjs awk '{ print $2 }' file.txt
node tools/wasm-alpine/run.mjs sed 's/foo/bar/' file.txt
```

`run.mjs` 只是 `bin/cli.js` 的入口；`bin/cli.js` 用 `node:wasi` 加载产物，
把当前目录 preopen 为 `.`，并通过 `src/host.js` 提供 in-memory pipe 与
`env.*` import。直接 `node tools/wasm-alpine/bin/cli.js ...` 也可以。

需要把产物放到别处（例如 T3 的 bundle）时，可用
`WASM_ALPINE_WASM=/path/to/busybox.wasm` 覆盖默认的
`build/wasm-alpine/busybox.wasm`。

## 验收

```bash
node tools/wasm-alpine/check.mjs
```

- 若 `build/wasm-alpine/busybox.wasm` 不存在，先调用 `build.sh`；
  `WASM_ALPINE_SKIP_BUILD=1` 时改为直接报错（适合 CI 单独 build）。
- 任一断言失败以非 0 退出；全部通过时最后一行固定为
  `PASS: wasm alpine busybox`。

仓库级 secret 门禁可另外运行 `make check-wasm-secrets`，末行为
`PASS: no wasm secrets`。

## 固定版本与校验和

| 输入 | 版本 | SHA-256 |
| --- | --- | --- |
| BusyBox 源码 | 1.38.0（Alpine edge 包 `1.38.0-r8`） | `34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2` |
| wasi-sdk（x86_64-linux） | 29.0 | `87d1d1a2879d139cdc624b968efad3d4a97b8078cdff95e63ac88ecafd1a0171` |

- BusyBox tarball：<https://busybox.net/downloads/busybox-1.38.0.tar.bz2>
- wasi-sdk release：<https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-29>

`BUSYBOX_VER`/`BUSYBOX_SHA256`/`WASI_SDK_VERSION`/`WASI_SDK_SHA256` 可用环境
变量覆盖，但版本和校验和必须成对修改；默认值就是上表。

## 第三方来源与 License

- **BusyBox 1.38.0**：GPL-2.0-only，<https://busybox.net/>。二进制
  `busybox.wasm` 是 GPL-2.0-only 作品；对应源码由 `build.sh` 从上述固定
  tarball 获取，补丁在本目录 `patches/` 内。
- **busybox-wasi**：<https://github.com/breeze833/busybox-wasi>，commit
  `2234da7efecff53a1bf7a48d81f35b8085c95ae2`（release 1.38.0-build1），
  GPL-2.0-only，见 `LICENSE.busybox-wasi`。本目录的 `patches/`、
  `configs/wasi_defconfig`、`src/shim/`、`src/host.js` 与 `bin/cli.js`
  （仅改产物路径、preopen 与报错文案）均来自该仓库。
- **musl-compat 头文件**（`src/shim/musl-compat/`）：musl libc 头文件
  （MIT），由 busybox-wasi 随 shim vendored；只用于交叉编译，不进入 wasm。
- **wasi-sdk 29.0**：Apache-2.0 WITH LLVM-exception，
  <https://github.com/WebAssembly/wasi-sdk>。构建时下载，不随仓库分发。

## 被 wasm-tty bundle 引用（T3）

T3 打包时把产物放到 bundle 的 `wasm/busybox.wasm`：

```
build/wasm-alpine/busybox.wasm  →  <bundle>/wasm/busybox.wasm
tools/wasm-alpine/run.mjs       →  <bundle>/bin/busybox-cli.mjs
tools/wasm-alpine/bin/cli.js    →  <bundle>/bin/cli.js
tools/wasm-alpine/src/host.js   →  <bundle>/src/host.js
```

bundle 里的 runner 若保持 `bin/cli.js` + `src/host.js` 的相对布局，可用
`WASM_ALPINE_WASM=$PWD/wasm/busybox.wasm node bin/busybox-cli.mjs sh -c '...'`
启动。`build.sh` 生成的 wasm 与 toolchain 都不入库（`build/` 被
`.gitignore` 忽略），bundle 构建应在 CI/本机先跑 `build.sh`。