# wasm Alpine BusyBox TTY（Pages 根页面）

这里是 GitHub Pages 站点的根页面资产：一个**预构建的 wasm Alpine 基础镜像**
交互终端。页面里的 xterm.js 通过 `SharedArrayBuffer` 把键盘字节送进
DedicatedWorker；Worker 用 `tools/wasm-linux/linux-host.mjs` + `vfs.mjs` 运行
`build/wasm-linux/sh-async.wasm`（BusyBox v1.38.0，ash），所有 shell 输出都来自
wasm guest 的 `write(2)`。

## 输入会本地回显

Guest 的 std fd 不是真实 PTY：没有 line discipline，`TCSETS` 返回 `ENOTTY`，
所以 ash 不会回显输入。页面因此自己做行缓冲和本地回显：

- 可打印字符立即显示；Backspace 按 code point 删除；Enter 显示换行并把整行
  一次送入 SAB；Ctrl+C 显示 `^C` 并发送 `\x03`；空行 Ctrl+D 发送 `\x04`，
  不关闭输入；方向键会取历史或忽略，不会回显乱码。
- 本地回显只是页面 UI，不是 guest 输出：`window.__ALPINE.termText()` 仍只包含
  真实 guest 字节，`screenText()` 才包含完整屏幕。
- `help` / `?` 由页面本地处理，显示以 `[help]` 开头的说明后，只向 guest 发一个
  空行让真实 ash 重出提示符；`clear` 也是本地清屏。它们不会进入 guest，因此
  不会出现 `sh: help: not found`。

## 命令边界

镜像只有 **23** 个 BusyBox applet（`/bin/<name> -> busybox`）：

```
ash awk cat cut echo false grep head ls mkdir printf pwd
rm sed sh sort stat tail touch tr true uname wc
```

没有 `apk`、`vi`、`git`、`wget`、`ps`、`top`，也没有动态链接包集，不能 `apk add`。
`busybox --list`（或 `ls /bin`）是 guest 自己的清单；页面不会把缺失命令伪装成
可用。

**它不是什么：**

- 不是 apk 包管理器或完整的 Alpine 用户态。这是只有 BusyBox 和一份静态
  libc 的**基础镜像/子集**。
- 不是模拟器，没有远程 TTY/后端；`hostExec` 恒为关闭，guest 没有网络和
  host 进程派生。
- 不是旧的 uya-agent TUI。旧 TUI 仍在站点的 `agent.html`
  （页面源码 `web/index-tui.html`），两者互不影响。

## 文件

| 文件 | 内容 |
| --- | --- |
| `index.html` | TTY 页面（由生成的 `alpine.html` 原样复制） |
| `alpine-page.js` | xterm + 页面侧行编辑/本地回显 + SAB 驱动，暴露 `window.__ALPINE` |
| `alpine-worker.bundle.js` | Worker bundle：entry-worker + fs/process shims + 真实 `linux-host.mjs`/`vfs.mjs` |
| `tty-layout.mjs` | 页面与 Worker 共用的 SAB 布局（64 B 控制字 + 8 KiB 输入环 + 256 KiB 输出环） |
| `image.json` | 镜像清单：目录/普通文件/symlink、字节数、sha256、guest 路径 |
| `image/**` | 清单里的普通文件：`bin/busybox`、`dev/null`、`etc/*`；applet symlink 不落地，由清单描述 |

`vendor/xterm/` 与 `coi-serviceworker.js` **不在**本目录：它们由
`tools/wasm-browser/build-pages.mjs` 从 `web/` 复制到站点根，Alpine 页面和旧
TUI 页面共用。

当前镜像证据：

- `image/bin/busybox`：1009631 B，
  sha256 `f4d9be040d4e5f4f5e4017f7c6b629f697f8079c7b604466a85c5b47ae54baa1`
- `image.json`：23 个 applet（`ash awk cat cut echo false grep head ls mkdir
  printf pwd rm sed sh sort stat tail touch tr true uname wc`），
  `/bin/<applet> -> busybox` 由清单描述；`/proc/self/exe -> ../../bin/busybox`
  供 BusyBox standalone ash 的 fork/exec 使用。

## 本地复现

这些文件是从 `tools/wasm-alpine-pages/browser/` 的生成产物复制来的，源头
不在本目录维护：

```sh
# 1) 生成 bundle、最小镜像和本地 site/
node tools/wasm-alpine-pages/browser/build.mjs

# 2) 真机（headless Chromium）验收：本地命令行回显 + 真实 guest 输出
#    ALPINE-WASM-OK + [help] 本地帮助 + 随后 ls /bin + EOF rc=0
node tools/wasm-alpine-pages/browser/check-browser-tty.mjs

# 3) 把 build/wasm-alpine-pages/browser/site/ 里的以下资产同步到本目录：
#    alpine.html -> index.html
#    alpine-page.js、tty-layout.mjs、alpine-worker.bundle.js
#    image.json、image/**
#    （vendor/xterm 与 coi-serviceworker.js 不要复制到这里）
```

验收成功末行是 `PASS: wasm-alpine browser TTY`；脚本会打印完整终端屏幕尾部
（包含自己输入的命令行和 `[help]`）以及只含 guest 字节的 transcript 尾部。

## 接入静态站

`make wasm-pages` / `node tools/wasm-browser/build-pages.mjs` 会把本目录装配到
站点根：`index.html`、`alpine-page.js`、`alpine-worker.bundle.js`、
`tty-layout.mjs`、`image.json`、`image/**`，同时保留 `agent.html`（旧 TUI）、
`tui.js`/worker、`config.js`、`vendor/xterm`、`coi-serviceworker.js` 和
`wasm/*.wasm`。

只检查静态布局（不需要浏览器）：

```sh
node tools/wasm-browser/check-pages-alpine.mjs --root /tmp/alpine-dist
# 末行：PASS: Alpine Pages layout
```

所有引用都是相对路径，可部署在 `https://<user>.github.io/<repo>/` 项目页
子路径下；Pages 不能发 COOP/COEP，`coi-serviceworker.js` 会在首次访问时补齐
跨源隔离并自动 reload 一次。

## 缓存与版本

Pages 对同名静态资源默认缓存 10 分钟。页面、`tty-layout.mjs` 和 Worker
bundle 必须**同版本**，否则新页面可能配到浏览器缓存的旧 Worker，出现“命令
能输入但根目录为空 / 切换目录失败”这类假故障。

- `alpine-page.js` 顶部的 `ASSET_VERSION` 是唯一版本号：`index.html` 用
  `alpine-page.js?v=<版本>`，页面 import `tty-layout.mjs?v=<版本>`，Worker
  用 `alpine-worker.bundle.js?v=<版本>`；`check-pages-alpine.mjs` 会强制这三处
  一致。
- 任何页面/Worker 行为变更都要 bump `ASSET_VERSION`；只改文档不需要。
- `coi-serviceworker.js` 对受控的导航请求使用 `cache: 'no-cache'`，让新的
  `index.html` 尽快替换旧页面；普通子资源仍按版本化的 URL 正常缓存。
- 若某个已打开的旧标签仍显示旧行为，先硬刷新（Ctrl+Shift+R）再试；新页面
  不会连接旧版本号的 Worker URL。

## 边界

- 镜像只有清单里的目录、23 个 BusyBox applet 和几个 `etc` 文件；没有
  PTY/job control，终端三个 std fd 由 `process.stdin/stdout/stderr.isTTY` +
  `TCGETS/TIOCGWINSZ` 模拟，`tcsetattr` 返回 `ENOTTY`（所以回显在页面侧）。
- `dev/null` 在 memfs 里是零长普通文件（可读 EOF、可重定向），不是设备节点。
- 该预构建镜像的 ash `exit` builtin 会触发 Asyncify 跨 `longjmp` 的 guest
  trap；结束会话请关闭输入（EOF，验证为 `rc=0`）。页面会如实显示错误，不
  伪造成功。
- 本地回显、`[help]` 和 `clear` 都是页面 UI，不是 guest 命令输出；不要据此
  声称镜像里有 `help`/`clear`/`apk`/`ps`/`top`。
- 完整构建/镜像来源说明见
  `tools/wasm-alpine-pages/browser/README.md`。
