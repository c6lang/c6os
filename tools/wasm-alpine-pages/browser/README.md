# wasm-alpine 浏览器 BusyBox TTY

纯 wasm 的 Alpine/BusyBox 交互终端：页面里的 xterm.js 通过 SharedArrayBuffer
把键盘字节送进 DedicatedWorker，Worker 用**未修改的**
`tools/wasm-linux/linux-host.mjs` + `vfs.mjs` 运行
`build/wasm-linux/sh-async.wasm`（BusyBox v1.38.0，含 ash、fork/exec）。
没有模拟器、没有远程后端、没有静态假文本。

```
alpine.html / alpine-page.js
  xterm.js  ──onData──▶  SAB 输入环 ──▶  fs-shim readSync(fd 0) ──▶ guest ash
  xterm.write ◀─ drain ── SAB 输出环 ◀── fs-shim writeSync(fd 1/2) ◀── guest
                                   Worker: alpine-worker.bundle.js
                                   = entry-worker + fs/process shims + memfs
                                     + tools/wasm-linux/{linux-host,vfs}.mjs
```

## 复现

```sh
node tools/wasm-alpine-pages/browser/build.mjs
node tools/wasm-alpine-pages/browser/check-browser-tty.mjs
```

第二条在真实 headless Chromium（`/usr/bin/chromium`，CDP 驱动）里启动页面，
等待真实 ash 横幅/提示符 `/ #`，用 `window.__ALPINE.type('echo ALPINE-WASM-OK\r')`
断言出现**独立的一行** `ALPINE-WASM-OK`（排除命令回显），再 `ls /bin` 断言输出
含 `busybox`；最后关闭输入环，断言 guest EOF 退出 `rc=0`。末行：

```
PASS: wasm-alpine browser TTY
```

失败时会打印页面 console、Worker 错误、完整 status JSON 和终端尾部并 `exit 1`。
可覆盖的环境变量：`CHROMIUM=/path/to/chromium`、`ALPINE_TTY_TIMEOUT_MS`、
`ALPINE_TTY_PROMPT_TIMEOUT_MS`、`ALPINE_TTY_COMMAND_TIMEOUT_MS`、
`WASM_ALPINE_DEPS_DIR`、`WASM_ALPINE_IMAGE`。

## 产物与镜像

`build.mjs` 只写 `build/wasm-alpine-pages/browser/`（`build/` 不入库）：

| 路径 | 内容 |
| --- | --- |
| `alpine-worker.bundle.js` | esbuild 打出的 Worker bundle，含真实 `linux-host.mjs`+`vfs.mjs` |
| `image/` | 最小镜像（`bin/busybox` + applet symlink + `etc/*` + `dev/null` + `home/user` + `tmp` + `proc/self/exe`） |
| `image.json` | 镜像清单：目录/普通文件/symlink、大小、sha256、guest 路径 |
| `build-info.json` | bundle/镜像/busybox 的字节数与 sha256（checker 交叉校验） |
| `site/` | 本地验收站点：`alpine.html`、`alpine-page.js`、`tty-layout.mjs`、bundle、`image.json`+`image/`、`vendor/xterm/`、`coi-serviceworker.js` |

镜像来源优先级：

1. `WASM_ALPINE_IMAGE` 指定的目录；
2. 已存在的 `tools/wasm-alpine-image/image`（要求含 `bin/busybox` 与 `bin/sh`）；
3. 否则从 `build/wasm-linux/sh-async.wasm` 生成最小镜像。

applet：`ash awk cat cut echo false grep head ls mkdir printf pwd rm sed sh
sort stat tail touch tr true uname wc`（均为 busybox symlink）。

镜像里两个不显眼但必要的项：

- `proc/self/exe -> ../../bin/busybox`：BusyBox ash 的
  `FEATURE_SH_STANDALONE` 在 fork 后用 `execve("/proc/self/exe", argv)` 运行
  applet；`linux-host` 的 execve(221) 按 guest VFS 解析该路径，所以它必须真实
  指向 busybox；
- `dev/null` 是零长普通文件（memfs 没有设备节点），可读 EOF、可重定向，但写入
  会让文件增长。

## TTY 协议（`tty-layout.mjs`，页面与 Worker 共用）

一个 `SharedArrayBuffer`：64 B 控制字（16×Int32）+ 8 KiB 输入环 + 256 KiB
输出环；环大小是 2 的幂，用 head/tail 计数与 mask 访问。

- 输入：页面写环并 `Atomics.store/notify(IN_HEAD)`；Worker 的 `readSync(0)` 在
  `Atomics.wait(IN_HEAD)` 上阻塞，只有页面 `__ALPINE.close()` 置
  `IN_CLOSED` 后才返回 EOF（空环绝不冒充 EOF）。
- 输出：Worker 写满输出环后 `Atomics.wait(OUT_TAIL)`，页面 drain 后发布
  `OUT_TAIL` 并 notify；页面消失时置 `PAGE_CLOSED`，Worker 以 EPIPE 结束而
  不是永久阻塞。
- 几何：页面把 cols/rows 写进控制字；`process.stdout.columns/rows` 与
  `TIOCGWINSZ` 都读同一份数据，`term.onResize`/窗口 resize 即时更新。
- 计数器（`guestOutBytes`/`guestInBytes`/`readCalls`/`waitCalls`/`outAckBytes`）
  只统计真实过环的字节，验收时直接打印。

`alpine.html` 用 `coi-serviceworker.js`（未隔离时自动注册并 reload）兜底；
本地 checker 的 HTTP server 直接发
`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy:
require-corp`，所以 `crossOriginIsolated === true`、SAB 可用。

## 一个不在本目录修复的边界：`root: "/"` 与 Vfs 沙箱

`Vfs._insideRoot()` 用 `realPath === root || realPath.startsWith(root + "/")`；
当 root 为 `/` 时前缀是 `//`，任何真实路径都不匹配。浏览器 memfs 卷本身挂载在
`/`，整个卷就是 guest root，因此 `fs-shim.mjs` 在 guest root 为 `/` 时把
`realpathSync` 的**沙箱见证值**报告为 `/`（`__setGuestRoot` 在 `runWasm` 前
调用）。文件数据仍走 `Vfs.resolve()` 返回的真实 memfs 路径；非 `/` root 时
保持 memfs 原行为。这样 required 的
`runWasm('/bin/sh', { root: '/', cwd: '/home/user', ... })` 才能工作，且不需要
改 `vfs.mjs`。

## 边界（明确不是什么）

- 这是 **wasm-linux Alpine 基础镜像**的 BusyBox TTY，不是 apk 包管理器/动态
  链接包集；镜像只有上面 23 个 applet 和 `sh-async.wasm` 的静态链接 libc。
- 不是 uya-agent 页面，也不是 c6os TUI；与本仓库 `web/` 的现有页面互不影响。
- 不是远程 TTY/模拟器：没有网络、没有 host spawn，`hostExec` 恒为
  `{ enabled: false }`；所有 shell 输出都来自 wasm guest 的 `write(2)`。
- 没有 PTY/job control/会话与进程组；终端的三个 std fd 由 `process.stdin/
  stdout/stderr.isTTY` + `TCGETS/TIOCGWINSZ` 模拟，足够 ash 交互，
  `tcsetattr` 在 std fd 上返回 `ENOTTY`。
- **`exit` builtin 会触发 guest trap**：`sh-async.wasm` 的 ash 用 `longjmp`
  实现 `exit`，Asyncify 无法跨过该 `longjmp`（wasm `unreachable`）。页面会显示
  真实的 Worker 错误并停止；正确结束会话的方式是关闭输入（EOF，验证为
  `rc=0`）。这是该预构建镜像的既有问题，本目录不伪造成功。
- Pages 自动部署未接入（按任务要求）；集成时需让 Pages 具备 COOP/COEP
  （`coi-serviceworker.js` 已随 site 复制）并把 `site/` 作为静态根。

## 文件

| 文件 | 作用 |
| --- | --- |
| `build.mjs` | esbuild bundle、镜像生成/复用、`image.json`、site 组装、build-info |
| `entry-worker.mjs` | 收 SAB → fetch 镜像进 memfs → `runWasm('/bin/sh')` → 状态/统计消息 |
| `fs-shim.mjs` | memfs + std fd 0/1/2 绑定 TTY 环 + root `/` 沙箱见证 |
| `tty-state.mjs` | Worker 侧阻塞读/流控写/计数 |
| `tty-layout.mjs` | 页面/Worker 共用的 SAB 布局与视图 |
| `process-shim.mjs` | `process` polyfill；stdio `isTTY`/`columns`/`rows` 来自 TTY |
| `alpine.html` / `alpine-page.js` | xterm 页面、输入/输出/缩放桥、`window.__ALPINE` |
| `check-browser-tty.mjs` | HTTP server + headless Chromium CDP 验收 |
| `crypto/child_process/url/buffer/events/stream` shim | 浏览器没有的 Node 内置模块（`globals-install`/`inject-*` 同 spike） |

依赖 `esbuild`/`memfs`/`path-browserify`/`buffer` 只装在
`/tmp/alpine-spike-deps`（`WASM_ALPINE_DEPS_DIR` 可改），仓库没有新增
`package.json`、没有提交二进制。
