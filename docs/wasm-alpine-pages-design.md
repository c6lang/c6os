# wasm-linux Alpine 镜像跑在 GitHub Pages（纯 wasm，非模拟器）

> 状态：进行中 · 关联：[wasm-linux-alpine-v4-design.md](wasm-linux-alpine-v4-design.md)、
> [wasm-browser.md](wasm-browser.md)、[pages-defaults-design.md](pages-defaults-design.md)

## 1. 目标与边界

**目标**：在 GitHub Pages 的静态页面上，用浏览器 Web Worker 运行
**wasm32-linux 的 Alpine 镜像**（BusyBox ash + Alpine 基础工具），打开页面
即可进入 shell TTY，执行 `busybox`/`ls`/`cat`/`echo`/`mkdir`/`cd` 等基础
命令。只用 wasm，不使用 x86 模拟器、qemu、v86 或远程 TTY 后端。

**非目标 / 明确不声称**：

- 不是运行 x86-64 Alpine 包，也不是 Linux 内核/虚拟机；没有 qemu/v86。
- 不声称 `apk`、动态加载器、`dlopen`、完整 Alpine 包仓库或任意 apk 安装。
- 不声称完整 V4 自举；编译器/工具链仍受 [wasm-linux-alpine-v4-design.md]
  的缺口限制。
- 不把 Node 的 `linux-host.mjs` 直接说成浏览器可用；必须通过浏览器适配层
  和真实 headless Chromium 验收。

## 2. 镜像格式

镜像是一个可确定性重放的 **rootfs 目录 + manifest**（后续可打成 tar）：

```text
image/
  bin/busybox.wasm        # 实际文件（BusyBox ash + 多 applet，Asyncify）
  bin/sh -> busybox.wasm  # 相对符号链接；ash applet
  bin/ash -> busybox.wasm
  bin/ls -> busybox.wasm
  bin/cat -> busybox.wasm
  bin/echo -> busybox.wasm
  bin/mkdir -> busybox.wasm
  bin/rm -> busybox.wasm
  bin/cp -> busybox.wasm
  bin/mv -> busybox.wasm
  bin/test -> busybox.wasm
  bin/printf -> busybox.wasm
  bin/make.wasm           # 可选：GNU make wasm（Asyncify）
  etc/profile, etc/passwd, etc/hostname, etc/resolv.conf
  dev/null
  home/user
  tmp/, var/tmp/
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

- 新增 `web/alpine.html` + `web/alpine-tui.js`（复用 xterm.js / SAB 模式）。
- 默认打开页面显示 **Alpine BusyBox TTY**；原 uya-agent TUI 保留链接
  （`index-tui.html`），不删除现有功能。
- 页面从相对路径加载 `alpine/host-worker.js` 和 `alpine/image/`，支持
  GitHub Pages 项目子路径。
- `tools/wasm-browser/build-pages.mjs` 复制 Alpine 资产；Pages 自动部署
  workflow 复用已发布镜像，或首次手工发布镜像后再交给 workflow。

## 5. 验收

1. **镜像**：`node tools/wasm-alpine-image/check-image.mjs` 在 Node
   `linux-host.mjs` 上跑 `/bin/sh -c 'echo ...; ls /; ...'` PASS，
   manifest 校验和/文件类型/import 只含 `linux.*`。
2. **浏览器 spike**：headless Chromium 打开本地页面，看到 guest 的
   `hello` 输出（证明 bundle + memfs + stdio）。
3. **浏览器 TTY**：headless Chromium 打开 `alpine.html`，等待 BusyBox
   提示符，输入 `echo ALPINE-WASM-OK` 并看到输出；再执行
   `busybox | head` 或 `ls /bin`；断言不是 uya-agent、不是静态假文本。
4. **线上 Pages**：把同一页面/资产部署到 `gh-pages` 后，用真实
   `https://c6lang.github.io/c6os/alpine.html` 重跑第 3 步；通过才可宣布
   本目标完成。
5. 回归：`uya-agent` TUI 页面仍可加载（不要求 LLM 回复）；Pages
   自动部署 workflow 仍成功。

成功末行统一为：

```text
PASS: wasm-linux Alpine TTY in GitHub Pages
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
2. **可用命令少**。wasm BusyBox 镜像只有 23 个 applet
   (`ash awk cat cut echo false grep head ls mkdir printf pwd rm sed sh sort
   stat tail touch tr true uname wc`)，没有 `apk`/`vi`/`git`/`wget`/`ps`/`top`。
   这是当前静态 wasm 基础镜像的真实边界，不能靠页面伪装；页面加 `help` 命令和
   可见说明，明确列出可用 applet 与缺失项。

验收：本地 headless Chromium 必须断言“输入命令行出现在终端里”，再执行
`echo`/`ls /bin`；同时确认镜像根目录真的存在（`ls /` 列出 `bin`/`dev`/`etc`/
`home`/`proc`/`root`/`tmp`，`cd /home` 后 `pwd` 为 `/home`，`ls /home` 为
`user`）。线上 Pages 用同样断言重跑；页面、`tty-layout` import 和 Worker 共享
`ASSET_VERSION` 查询串，避免新页面配到浏览器缓存的旧 Worker。成功末行仍为
`PASS: live GitHub Pages Alpine TTY`。

## 8. F1 落地：更完整的 BusyBox + 实时 procfs（2026-12-01）

第 7 节第 2 点列出的“命令少”在这一轮按 F1 子集推进，不再是最终边界：

- `tools/wasm-linux/build-busybox.sh` 的 APPLETS 从 23 扩到 41，新增
  `ps top free kill find tar gzip less vi clear sleep date env xargs which
  du df mount`；42 个目标名全部编过，`busybox --list` 输出 41 行（含
  `busybox` 自身）。排除项：无（没有编译失败的 applet 需要记录）。
- `linux-host.mjs` 新增按 guest 进程表动态生成的 procfs：
  `/proc/<pid>/{stat,status,cmdline,comm,maps,exe,cwd,root}`、
  `/proc/meminfo`、`/proc/uptime`、`/proc/loadavg`、`/proc/version`；
  rss 按 wasm32 musl 的 64 KiB 页换算，CPU/负载来自真实调度计数。
  `/proc/self` 是调用进程的别名，`/proc/self/exe` 从进程 `execPath` 解析，
  镜像不再需要 `proc/self/exe` symlink。
- `ps`/`top -b -n 1`/`free` 在 Node host 与 headless Chromium 里都读到真实
  guest 数据；浏览器 checker 的末行改为
  `PASS: wasm-alpine fuller userland`。
- 仍未做：`apk`、动态链接、完整 Alpine 包集；这仍是 F2/F3 的范围。
