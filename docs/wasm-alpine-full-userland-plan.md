# wasm Alpine 用户态 / apk 构建计划

## 0. 先澄清“完整 Alpine”的含义

当前浏览器里的 Alpine 是 **wasm32-linux 的 BusyBox 基础镜像**：

- F1 已有 41 个 BusyBox applet（含 `ps`、`top`、`free`、`vi` 与实时
  `/proc`），但仍没有 `apk`、动态链接和官方 Alpine 包集；
- 全部是静态 wasm32 二进制，经 `linux.syscall` 在 Worker 中执行；
- 没有 x86 模拟器，也没有官方 Alpine 包仓库。

**不能直接把 Alpine 官方 x86_64 的 `.apk` 装进来运行**：`apk` 包里的
`/bin/busybox`、`/usr/bin/*` 是 x86_64 ELF，wasm 宿主只能实例化
WebAssembly。要真正得到“完整 Alpine 用户态”，只有两条路：

1. **重编整个用户态**：把 aports 的包用 `wasm32-unknown-linux-musl` 重新
   编译，建立 wasm 包仓库，并让 apk-tools 管理它；动态链接还需要 wasm
   dynamic loader / shared libc。这是一个长期发行版构建工程，不是
   `apk add` 一个开关。
2. **跑 x86 模拟器**（qemu/v86）再装官方包。这与本项目“纯 wasm、无模拟器”
   的既定边界冲突。

本计划走路线 1 的**可验收子集**，并逐级扩大；不会把 x86 包伪装成可运行，
也不会声称一次性完成全部 aports。

## 1. 目标（分阶段）

### F1. 完整 BusyBox + /proc

- 重新构建 BusyBox 1.38.0 wasm32-linux，开启更多 applet：
  `ps`, `top`, `free`, `kill`, `clear`, `find`, `tar`, `gzip`, `less`,
  `vi`（能编过才纳入；不能编的必须列明）。
- 在 `linux-host.mjs` / 浏览器 shim 中提供**最小 procfs 视图**：
  `/proc/self/stat`, `/proc/self/status`, `/proc/self/cmdline`,
  `/proc/self/exe`, `/proc/meminfo`, `/proc/uptime`, `/proc/loadavg`,
  `/proc/<pid>/...`（当前 guest 进程表）。
- 验收：真实 TTY 里 `ps` 列出 ash/ps，`top -b -n 1` 有标题和进程行，
  `free` 不崩；`ls /` / `cd /home` 保持正常；echo/help/EOF 回归。

**F1 状态：已完成（2026-12-01，wasm 基础用户态子集）。** 实际结果：

- 请求的 42 个 applet 名（原 23 + `ps top free kill find tar gzip less vi
  clear sleep date env xargs which du df mount`）全部编译链接成功，
  `busybox --list` 报告 41 行（`busybox` 自身也列出）；没有因编译失败而排除
  的 applet。
- `linux-host.mjs` 增加真实 procfs：`/proc/<pid>/{stat,status,cmdline,comm,
  maps,exe,cwd,root}`、`/proc/meminfo`、`/proc/uptime`、`/proc/loadavg`、
  `/proc/version`；`/proc/self` 指向调用进程，`/proc/meminfo` 的内存数字来自
  真实 guest 内存模型，不是静态常量。
- Node 验收：`check-busybox.mjs` 与 `check-image.mjs` 均 PASS，`ps` 输出
  `1 root ... R` 行，`top -b -n 1` 有 `Mem:`/`CPU:`/`PID PPID`，`free`
  有 `Mem:`/`Swap:`。
- 浏览器验收：headless Chromium 通过 `ps`、`top -b -n 1`、`free` 与原有
  echo/help/ls/cd/EOF 断言，末行 `PASS: wasm-alpine fuller userland`。
- 仍未做（F2/F3）：`apk` 本地仓库、动态链接/shared libc、官方 aports 包集。
  本结果不能称为“官方完整 Alpine”。

### F2. apk-tools（wasm）与 wasm 包仓库

- 从 APKBUILD 源码 pin 构建 **apk-tools** 静态 wasm32-linux；先只支持本地
  文件仓库，不接官方 x86 仓库。
- 定义 wasm APK 包格式（普通 `.apk` tar + `.PKGINFO`），包内容只允许
  wasm32 二进制/数据；建立最小仓库（busybox、coreutils、bash、make），用
  `apk add --allow-untrusted --repository file:///repo` 安装。
- 验收：`apk --version`；`apk add hello` 后 guest 内出现文件并可执行；
  `apk del` 清理；不伪造签名/网络。
- 明确：这仍不是官方 Alpine 仓库，不能 `apk add curl` 拿 x86 包。

### F3. 更多用户态包

- 按 aports pin 继续重编：`coreutils`, `bash`, `make`, `findutils`,
  `grep`, `sed`, `gawk`, `tar`, `gzip`, `less`, `vim`（按依赖/可行性排序）。
- 每个包必须有来源 pin、sha512、import 只含 `linux.*`、真实 smoke test。
- 动态链接 / shared libc 单独作为长期项，不混进 F1/F2。

### F4. 页面和镜像

- 生成可加载镜像（manifest + 文件），页面 TTY 默认可 `ps/top/apk`。
- Pages 自动部署和线上 headless Chromium 验收，必须包含 `ps`/`top` 与
  `apk add` 的真实输出。

## 2. 验收底线

- 任何 PASS 必须来自真实 wasm guest 输出；不能页面伪造。
- `ps`/`top` 必须来自 BusyBox + procfs，不能用静态文本。
- `apk` 必须真的解包并写入 guest VFS；不能只打印版本。
- 官方 aports 全量包集不在本轮承诺内；报告必须写清“wasm 基础用户态”
  与“官方完整 Alpine”的差距。

## 3. 风险

- BusyBox 部分 applet 依赖 fork/ioctl/网络/`/proc`，可能无法静态编译；
  逐个按真实构建结果纳入或排除。
- procfs 是动态生成的视图，必须和 guest 进程表/内存模型一致，不能用假
  数字。
- apk-tools 自带 OpenSSL/zlib/签名依赖；优先 `--allow-untrusted` 本地
  仓库，签名链后续再做。
- 浏览器无真实网络流；包仓库先落 VFS/本地静态文件，不声称官方 CDN。
