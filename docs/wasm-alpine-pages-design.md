# wasm-linux Alpine 镜像跑在 GitHub Pages（纯 wasm，非模拟器）

> 状态：进行中 · 关联：[wasm-linux-alpine-v4-design.md](wasm-linux-alpine-v4-design.md)、
> [wasm-browser.md](wasm-browser.md)、[pages-defaults-design.md](archive/pages-defaults-design.md)（已归档）

## 1. 目标与边界

**目标**：在 GitHub Pages 的静态页面上，用浏览器 Web Worker 运行
**wasm32-linux 的 Alpine 镜像**（BusyBox ash + Alpine 基础工具），打开页面
即可进入 shell TTY，执行 `busybox`/`ls`/`cat`/`echo`/`mkdir`/`cd` 等基础
命令。只用 wasm，不使用 x86 模拟器、qemu、v86 或远程 TTY 后端。

**非目标 / 明确不声称**：

- 不是运行 x86-64 Alpine 包，也不是 Linux 内核/虚拟机；没有 qemu/v86。
- 不声称官方 Alpine x86_64 包仓库、动态加载器、`dlopen` 或任意 apk 安装；
  `apk` 只管理本地 wasm 仓库（无 TLS/签名链）。
- 不声称完整 V4 自举；编译器/工具链仍受 [wasm-linux-alpine-v4-design.md]
  的缺口限制。
- 不把 Node 的 `linux-host.mjs` 直接说成浏览器可用；必须通过浏览器适配层
  和真实 headless Chromium 验收。

## 2. 镜像格式

镜像是一个可确定性重放的 **rootfs 目录 + manifest**（后续可打成 tar）：

```text
image/
  bin/busybox             # 实际文件（BusyBox ash + 46 applet，Asyncify）
  bin/sh -> busybox       # 相对符号链接；其余 45 个 applet 同样由清单描述
  usr/bin/apk             # apk-tools 2.14.13-r0（wasm32）实际文件
  etc/apk/{arch,world,repositories}   # arch=wasm32；repositories=/repo/wasm
  lib/apk/db/{installed,triggers,lock,scripts.tar}  # 可写的空 DB
  repo/wasm/wasm32/APKINDEX.tar.gz
  repo/wasm/wasm32/hello-1.0-r0.apk  # wasm payload
  etc/profile, etc/passwd, etc/hostname, etc/resolv.conf
  dev/null
  home/user
  tmp/, var/tmp/, var/cache/apk/
  proc/                   # 空目录，内容由 linux-host 动态生成
  image.json              # {version, builtFrom, files:[{path,mode,size,sha256}], symlinks}
```

镜像构建脚本从现有仓库 build 产物复制，不把 wasm 二进制硬编码进 JS；
页面构建时把 `image/` 放进 `web/dist/alpine/`。镜像里的文件在浏览器里
由内存 VFS 提供，不依赖宿主文件系统。

## 3. 浏览器宿主

浏览器端新增独立的 **Alpine host worker**，核心是 Node `linux-host.mjs` 的
浏览器适配层（不是 `web/host-worker.js` 的 c6os/uya-agent ABI）：

1. **bundle**：用 esbuild 把 `tools/wasm-linux/linux-host.mjs` + `vfs.mjs`
   打成 worker；`node:fs`/`node:path`/`node:crypto`/`node:child_process`
   通过浏览器 shim 替换；`Buffer`/`process` 有最小 polyfill。
2. **内存 VFS**：`memfs`（或等价的自写 shim）挂载镜像；std fd 0/1/2
   映射到 xterm 输入/输出，而不是宿主进程 stdio。
3. **TTY**：stdin 从 SAB 输入环读取（`Atomics.wait`）；stdout/stderr 写到
   输出环；`TIOCGWINSZ` 由页面 resize 更新。
4. **进程语义**：BusyBox ash 需要 `fork/execve/wait4` 才能跑外部 applet；
   直接复用 `linux-host.mjs` 已有的 Asyncify fork/exec 实现，不新造假成功。
5. **镜像加载**：worker 启动时 `fetch('alpine/image.json')`，按 manifest
   把文件/符号链接装入内存 VFS，然后 `runWasm('/bin/sh', {root:'/',
   argv:['/bin/sh'], ...})`。

## 4. 页面

- 页面源码在 `tools/wasm-alpine-pages/browser/{alpine.html,alpine-page.js}`，
  构建后 `alpine.html` 原样变成 `index.html`。
- 默认打开页面显示 **Alpine BusyBox + apk TTY**；原 uya-agent TUI 保留链接
  （站点的 `agent.html`，来源 `web/index-tui.html`），不删除现有功能。
- 页面从相对路径加载 `alpine-page.js`、`alpine-worker.bundle.js` 和
  `image/`，支持 GitHub Pages 项目子路径。
- `build.mjs` 生成 bundle/镜像清单/site，`install-web.mjs` 同步到
  `web/alpine/`；`tools/wasm-browser/build-pages.mjs` 再把 `web/alpine/`
  装配到 `web/dist/`。本轮不发布 Pages，部署由主流程执行。

## 5. 验收

1. **镜像**：`node tools/wasm-alpine-image/check-image.mjs` 在 Node
   `linux-host.mjs` 上跑 `/bin/sh -c 'echo ...; ls /; ...'`、`apk --version`、
   `apk add ... hello`、`hello`、`apk info`、`apk del`，PASS；manifest
   校验和/文件类型/import 只含 `linux.*`。
2. **浏览器 spike**：headless Chromium 打开本地页面，看到 guest 的
   `hello` 输出（证明 bundle + memfs + stdio）。
3. **浏览器 TTY**：headless Chromium 打开 `alpine.html`，等待 BusyBox
   提示符，输入 `echo ALPINE-WASM-OK` 并看到输出；执行
   `ls /bin`、`ps`、`top -b -n 1`、`free`，以及完整的 apk 生命周期
   （`apk add`/`hello`/`apk info`/`apk del`）；再验证交互 `top` 的单键
   `q`/`Ctrl+C` 退出及退出后真实 `ls /`；断言不是 uya-agent、
   不是静态假文本。交互路径要求 BusyBox 开启
   `CONFIG_FEATURE_TOP_INTERACTIVE`、页面原样按键模式，以及 `poll(2)` 能
   从 SAB 输入环报告就绪。
4. **线上 Pages**：主流程部署到 `gh-pages` 后，用真实 Pages URL 重跑第 3 步
   （`check-pages-alpine-live.mjs`）；本轮不发布。
5. 回归：`uya-agent` TUI 页面仍可加载（不要求 LLM 回复）；Pages
   自动部署 workflow 仍成功。

成功末行统一为：

```text
PASS: wasm-linux Alpine image
PASS: wasm-alpine 46-applet apk userland
PASS: Alpine Pages layout
PASS: live GitHub Pages Alpine TTY   # 部署后
```

## 6. 风险

- `linux-host.mjs` 依赖 Node `fs` 的语义很深；浏览器 shim 必须逐项对齐
  `open/read/write/fstat/readdir/symlink`，否则镜像能加载但 shell 起不来。
- Asyncify 的 fork/exec 在浏览器 Worker 中仍应同步可重入；需验证不是
  只在 Node 下工作。
- 17 MB/3 MB wasm 首次加载、Pages 缓存和 COI service worker 可能让旧页面
  延迟；验收用无痕/强刷。
- Pages 单文件 100 MB 限制满足；镜像应远小于此。
- 这是 **wasm32-linux 用户态镜像**，不是“完整 Alpine 发行版”；报告必须
  按第 1 节边界写明。

## 7. 线上反馈修正（2026-12-01）

线上验收后用户反馈两点，作为第二轮验收：

1. **输入不回显**。guest 的三个 std fd 不是真实 PTY（`TCSETS` 返回
   `ENOTTY`，ash 没有行编辑/回显），页面此前把按键直接塞进输入环，所以屏幕
   上看不到自己打的字。修正放在**页面侧行编辑/本地回显**：可打印字符立即
   显示、退格删除、Enter 显示换行并把整行发给 guest；不伪造 guest 输出。
2. **可用命令少（当时）**。那一轮的 wasm BusyBox 镜像只有 23 个 applet
   (`ash awk cat cut echo false grep head ls mkdir printf pwd rm sed sh sort
   stat tail touch tr true uname wc`)，没有 `apk`/`vi`/`git`/`wget`/`ps`/`top`。
   这是当时静态 wasm 基础镜像的真实边界；页面加 `help` 命令和可见说明，
   明确列出可用 applet 与缺失项。该边界已由第 8 节（43 applet + procfs）
   和第 9 节（apk + 本地 wasm 仓库）继续缩小。

验收：本地 headless Chromium 必须断言“输入命令行出现在终端里”，再执行
`echo`/`ls /bin`；同时确认镜像根目录真的存在（`ls /` 列出 `bin`/`dev`/`etc`/
`home`/`proc`/`root`/`tmp`，`cd /home` 后 `pwd` 为 `/home`，`ls /home` 为
`user`）。线上 Pages 用同样断言重跑；页面、`tty-layout` import 和 Worker 共享
`ASSET_VERSION` 查询串，避免新页面配到浏览器缓存的旧 Worker。成功末行仍为
`PASS: live GitHub Pages Alpine TTY`。

## 8. F1 落地：更完整的 BusyBox + 实时 procfs（2026-12-01）

第 7 节第 2 点列出的“命令少”在这一轮按 F1 子集推进，不再是最终边界：

- `tools/wasm-linux/build-busybox.sh` 的 APPLETS 从 23 扩到 42，新增
  `ps top free kill find tar gzip less vi clear sleep date env xargs which
  du df mount uptime dmesg`；同时打开 `CONFIG_FEATURE_TOP_INTERACTIVE`，
  42 个目标名全部编过，`busybox --list` 输出 43 行（含
  `busybox` 自身）。排除项：无（没有编译失败的 applet 需要记录）。
- `linux-host.mjs` 新增按 guest 进程表动态生成的 procfs：
  `/proc/<pid>/{stat,status,cmdline,comm,maps,exe,cwd,root}`、
  `/proc/meminfo`、`/proc/uptime`、`/proc/loadavg`、`/proc/version`；
  rss 按 wasm32 musl 的 64 KiB 页换算，CPU/负载来自真实调度计数。
  `/proc/self` 是调用进程的别名，`/proc/self/exe` 从进程 `execPath` 解析，
  镜像不再需要 `proc/self/exe` symlink。
- `ps`/`top -b -n 1`/`free` 在 Node host 与 headless Chromium 里都读到真实
  guest 数据；当轮浏览器 checker 的末行是
  `PASS: wasm-alpine fuller userland`。
- 仍未做：动态链接/shared libc、官方 aports 包集；apk 本地仓库已由第 9 节
  落地。

## 9. F2 落地：apk-tools + 本地 wasm 仓库（2026-12-01）

- `build/wasm-apk/apk.wasm` 是真实的 apk-tools 2.14.13-r0（静态 wasm32）；
  `apk --version` 输出 `apk-tools 2.14.13-r0, compiled for wasm32.`。
- 镜像新增 `/usr/bin/apk`、`/etc/apk/{arch,world,repositories}`、可写的
  `/lib/apk/db/*`，以及本地仓库
  `/repo/wasm/wasm32/{APKINDEX.tar.gz,hello-1.0-r0.apk}`。
- `tools/wasm-apk/mkrepo.mjs` 生成 wasm-only 的 `hello-1.0-r0.apk`
  （payload：`/usr/bin/hello` + README），`hello` 输出 `hello from wasm apk`。
- 浏览器 `image.json` 带 `apk`/`repo` 元数据；`build.mjs` 不再生成无 apk 的
  最小镜像，`install-web.mjs` 负责同步 `web/alpine/`，当前
  `ASSET_VERSION=8`。
- 验收：`check-image.mjs`、`check-browser-tty.mjs`、`check-pages-alpine.mjs`
  均 PASS；浏览器末行 `PASS: wasm-alpine 43-applet apk userland`。线上
  `check-pages-alpine-live.mjs` 已加入 apk 断言，部署后执行。
- 边界不变：没有 TLS/签名链，官方 x86_64 包不可用，`git`/`wget` 仍缺失；
  这不是官方完整 Alpine。

## 10. Ctrl+C：前台进程的真实 SIGINT（后续修正）

- 页面 `interruptLine()` 仍然本地回显 `^C\r\n` 并向 SAB 发送 `\x03`，但
  `tty-state.mjs` 的 `ttyRead` 把 VINTR 当作行规程动作：从输入环消费该字节，
  抛出 `errno=EINTR`/`signal=SIGINT` 的 `TtyInterrupt`，不再把它当数据返回给
  `cat`。`vfs.mjs` 的 `VfsError`/`asVfsError` 保留 `signal`，`linux-host.mjs`
  的 `syscall` 捕获后调用已有的 `sysSignalSend(SIGINT, proc.pid)`，然后返回
  `-EINTR`，不重复投递。
- SIG_DFL 走真实终止：`cat` 的 `wait4` 看到 WIFSIGNALED，`$?=130`，`ps`/`top`
  不再有残留行；`top`/ash 已安装的 handler 同步执行，blocked 信号保持
  pending。`sh-async.wasm` 需要导出 `__indirect_function_table`，否则 host
  无法按 table index 调用 handler。
- ash 的 SIGINT handler 以 `longjmp` 结束，而当前 wasm32 musl 构建的
  `longjmp` 是 `unreachable` trap，无法跨越宿主 JS 帧恢复。host 只在这个
  特定 trap 且 handler 已执行后，把下一次 fd 0 read 变成一个合成换行，让
  ash 的命令循环重新打印提示符；其他 handler trap 仍按错误处理。验收覆盖
  `cat` 中断、空提示符 Ctrl+C 不杀 shell、随后真实 `ls /`，并保留 `top`
  的 `q`/Ctrl+C 回归。
- 页面行为变更，`ASSET_VERSION` 从 `5` 升到 `6`，并重新生成
  `web/alpine/**`；BusyBox 镜像因导出函数表重新构建，`image.json`/README 的
  BusyBox 大小与 sha256 随之更新。

## 11. 提示符跟随 guest cwd（后续修正）

- 现象：`pwd` 已经显示 `/home/user`，但提示符始终是 `/ #`，`cd` 后也不更新。
  根因是 `entry-worker.mjs` 两处 `env.PS1` 硬编码 `/ # `，覆盖了镜像
  `/etc/profile` 里的 `PS1='\w \$ '`；Worker 不 source profile，而 BusyBox
  当时也没开 `CONFIG_ASH_EXPAND_PRMT`。
- 修复：Worker 两处环境统一为 `PS1='${PWD} # '`；
  `tools/wasm-linux/build-busybox.sh` 的 `FEATURES` 增加
  `CONFIG_ASH_EXPAND_PRMT`，ash 每次打印提示符都会重新展开当前 guest cwd。
  页面本来拥有行编辑和本地回显，所以不需要 libbb 的 bash 风格 `\w` 展开；
  `${PWD}` 直接由 ash 的 `expandstr` 处理。
- 页面把提示符识别为“以 `/` 或 `~` 开头、以 ` #` 结尾”的行；
  `promptSeen`/`promptRestored` 都接受动态 cwd，全屏 `top`/`vi` 退出后仍能
  自动恢复行编辑。检查器同时更新了命令回显剥离逻辑。
- `check-browser-tty.mjs` 断言：首屏 `/home/user #`，guest `pwd` 输出
  `/home/user`；`cd /home` 后 `/home #` + `pwd=/home`；`cd /tmp` 后
  `/tmp #` + `pwd=/tmp`；`cd /` 后 `/ #` + `pwd=/`；并保留 `top`/`cat`
  Ctrl+C/apk 回归。
- 页面行为变更，`ASSET_VERSION` 从 `6` 升到 `7`；BusyBox 因新增
  `ASH_EXPAND_PRMT` 从 1383295 B 变为 1383863 B，sha256
  `306a1dc86755358baff5e61961e8a6590f4edd2a781ce67c3d65b6da65bdde95`；
  `web/alpine/**` 与 `image.json` 已重新生成。

## 12. CJK/宽字符本地删除（后续修正）

- 现象：输入 `彻` 后按 Backspace，字符仍留在屏幕上。根因是页面本地行编辑
  把每个 UTF-16 code point 当成 1 个终端格：`eraseLastCodePoint()` 固定写
  `\b \b`，而 CJK/全角/假名/Hangul/emoji 在 xterm 里占 2 格，只擦 1 格会留下
  半个宽字符；`redrawLine()` 也按 code point 逐格擦除，历史回显同样错位。
- 修复：`alpine-page.js` 增加 `codePointWidth()` / `displayWidth()`；
  `graphemesOf()` 优先用 `Intl.Segmenter`（granularity `grapheme`），缺失时
  fallback 到 `Array.from`。Backspace 删除最后一个 grapheme，并按
  `graphemeWidth()` 擦除对应格数：宽 2 的 `中` 生成 `\b\b  \b\b`；宽 0 的
  combining/附加码点不擦除相邻 base。`redrawLine()` 用旧行总
  `displayWidth()` 清行再重画。`appendChar()` 仍原样本地 echo，`lineText`
  始终保存完整 UTF-8 行并在 Enter 时整行送 guest。
- `check-browser-tty.mjs` 新增回归：`__ALPINE.type('中文测试')` 后
  `pendingLine()` 精确匹配、当前屏幕行含这四字；发 4 次 `\x7f` 后
  `pendingLine` 依次为 `中文测`/`中文`/`中`/空串，当前屏幕行不再含
  `中/文/测/试`；再输入 `中文` + Enter，真实 guest 报 not-found 后 shell
  提示符回来，`pendingLine()` 为空且无 `RuntimeError`/trap。原有 prompt、
  `top`、`cat` SIGINT、apk 回归保留。
- 页面行为变更，`ASSET_VERSION` 从 `7` 升到 `8`；重新生成
  `web/alpine/**`。BusyBox 二进制和 43 applet 集合不变（Worker bundle 也未
  因本次页面改动而变化）。

## 13. F3 落地：46 applet（含 wget）+ 嵌套 net worker（2026-12-01）

> 第 7–12 节是当轮记录；当前状态以本节为准。

- BusyBox applet 从 43 扩到 **46**，新增 `wget`（HTTP/HTTPS 客户端）。
  `busybox --list` / `ls /bin` 都是 46 行，页面 help 的
  `BusyBox applets in this image (46)` 由 `APPLETS.length` 生成；镜像只缺
  `git`，help 的 `Not in this wasm image: git` 不再把 `wget` 说成缺失。
- 浏览器网络拆成两个 Worker：TTY Worker（`alpine-worker.bundle.js`）启动嵌套
  classic Worker `net-worker.bundle.js`，负责 guest 的 UDP:53 DoH（默认
  Cloudflare DoH，可用 `?doh=` 覆盖）和 TCP-over-WebSocket relay（`?relay=`
  或 localStorage）。页面把 `ASSET_VERSION` 传给 TTY Worker，后者用
  `net-worker.bundle.js?v=<ASSET_VERSION>` 取同一版本，避免页面、TTY Worker
  和 net worker 之间缓存错配。
- `ASSET_VERSION` 从 `8` 升到 `10`。`build.mjs` 生成 `site/` 时同时产出
  `alpine.html`、`alpine-page.js`、`alpine-worker.bundle.js`、
  `net-worker.bundle.js`、`tty-layout.mjs`、`image.json` 和 `image/**`；
  `build-info.json` 新增 `netWorkerBytes`/`netWorkerSha256`。
- `install-web.mjs` 把 `net-worker.bundle.js` 与页面/bundle/tty-layout/
  `image.json`/`image/**` 一起复制到 `web/alpine/`，并用 build-info 校验
  bundle 和 net worker 的字节数与 sha256；页面源文件的
  `tty-layout.mjs?v=10` import 必须与 `ASSET_VERSION` 一致。
- `tools/wasm-browser/build-pages.mjs` 把 `net-worker.bundle.js` 加入
  `ALPINE_FILES`/`TEXT_FILES`，`web/dist` 因此真正包含嵌套 net worker；
  `check-pages-alpine.mjs` 校验它存在、非空、URL 带版本，并通过 HTTP 200。
- 验收：`install-web.mjs` 末行 `web-alpine-assets-updated`；
  `check-pages-alpine.mjs --root web/alpine` 与 `--root web/dist` 均为
  `PASS: Alpine Pages layout`（v10、46 applet、net worker sha256
  `e4f724…`）。本轮不跑浏览器/线上验收。
