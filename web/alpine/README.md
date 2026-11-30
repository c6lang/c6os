# wasm Alpine BusyBox TTY（Pages 根页面）

这里是 GitHub Pages 站点的根页面资产：一个**预构建的 wasm Alpine 基础镜像**
交互终端。页面里的 xterm.js 通过 `SharedArrayBuffer` 把键盘字节送进
DedicatedWorker；Worker 用 `tools/wasm-linux/linux-host.mjs` + `vfs.mjs` 运行
`build/wasm-linux/sh-async.wasm`（BusyBox v1.38.0，ash），所有输出都来自
wasm guest 的 `write(2)`。

**它不是什么：**

- 不是 apk 包管理器或完整的 Alpine 用户态。这是只有 BusyBox 和一份静态
  libc 的**基础镜像/子集**，没有动态链接包集，不能 `apk add`。
- 不是模拟器，没有远程 TTY/后端；`hostExec` 恒为关闭，guest 没有网络和
  host 进程派生。
- 不是旧的 uya-agent TUI。旧 TUI 仍在站点的 `agent.html`
  （页面源码 `web/index-tui.html`），两者互不影响。

## 文件

| 文件 | 内容 |
| --- | --- |
| `index.html` | TTY 页面（由生成的 `alpine.html` 原样复制） |
| `alpine-page.js` | xterm + SAB 页面侧驱动，暴露 `window.__ALPINE` |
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

# 2) 真机（headless Chromium）验收：真实 guest 输出 ALPINE-WASM-OK + ls /bin
node tools/wasm-alpine-pages/browser/check-browser-tty.mjs

# 3) 把 build/wasm-alpine-pages/browser/site/ 里的以下资产同步到本目录：
#    alpine.html -> index.html
#    alpine-page.js、tty-layout.mjs、alpine-worker.bundle.js
#    image.json、image/**
#    （vendor/xterm 与 coi-serviceworker.js 不要复制到这里）
```

验收成功末行是 `PASS: wasm-alpine browser TTY`。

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

## 边界

- 镜像只有清单里的目录、BusyBox 和几个 `etc` 文件；没有 PTY/job control，
  终端三个 std fd 由 `process.stdin/stdout/stderr.isTTY` + `TCGETS/TIOCGWINSZ`
  模拟。
- `dev/null` 在 memfs 里是零长普通文件（可读 EOF、可重定向），不是设备节点。
- 该预构建镜像的 ash `exit` builtin 会触发 Asyncify 跨 `longjmp` 的 guest
  trap；结束会话请关闭输入（EOF，验证为 `rc=0`）。页面会如实显示错误，不
  伪造成功。
- 完整构建/镜像来源说明见
  `tools/wasm-alpine-pages/browser/README.md`。
