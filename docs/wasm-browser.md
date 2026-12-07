# 浏览器 / GitHub Pages 运行 TUI agent（使用与部署）

> 状态：**B0–B4 已验收**（2026-11-30）。设计见
> [wasm-browser-design.md](archive/wasm-browser-design.md)（已归档）；Linux ABI 后端见
> [wasm-backend-design.md](wasm-backend-design.md)。
>
> 2026-12-07 校：部署路径换了 —— `pages.yml:56` 用
> `tools/wasm-browser/build-x64-alpine.mjs --root web/dist` 从 `web/x64-alpine`
> 构建站点根，本文件描述的 wasm32 页被 stage 到 `full/`；`make wasm-pages`
> （`Makefile:4879` → `build-pages.mjs`）只剩旧布局。§1、§3 已按现状改。

## 0. 现在能做什么

在**纯静态页面**里跑真实 TUI 版 uya-agent：

- `c6os.wasm`（Linux ABI 内核后端）+ `uya-agent.wasm`（17 MB，全量 Uya
  C99→wasm32）在专用 Web Worker 里执行，用 SharedArrayBuffer + `Atomics.wait`
  实现同步 syscall；页面主线程/嵌套 worker 负责异步网络。
- xterm.js 渲染 TUI，键盘字节经 SAB 进入 guest 的 stdin；`TIOCGWINSZ` 读页面
  终端尺寸。
- 网络：浏览器没有裸 TCP/DNS，页面经 **WebSocket ↔ TCP relay** 拿字节流，
  DNS 走 **DoH**；uya-agent 自带 TLS 原样工作，relay 只转发密文。
- GitHub Pages 兼容：页面资源全相对路径，可在项目页子路径
  `https://<user>.github.io/<repo>/` 工作；COOP/COEP 由 `coi-serviceworker.js`
  在页面侧补（Pages 不能设头）。

Pages 根页面现在是 **wasm Alpine BusyBox + apk TTY**（`web/alpine/` 的预构建
wasm 基础用户态：43 个 BusyBox applet + `/usr/bin/apk` + 本地 `/repo/wasm`
仓库；不是官方完整 Alpine，也不是模拟器）；旧的 uya-agent TUI 保留在站点的
**`/agent.html`**，`tools/wasm-browser/build-pages.mjs` 每次同时装配两者，
`check-pages-alpine.mjs` 负责 Alpine 布局的静态验收。
`tools/wasm-browser/check-pages-alpine-live.mjs` 直接验收线上 GitHub Pages：
除 guest 的 `ALPINE-WASM-OK` 与 `ls /bin` 外，还断言页面本地命令行回显
（`screenText()` 含 `/ # echo ALPINE-WASM-OK`）、页面本地 `[help]`
（43 个 applet + apk + 本地仓库，且不进入 guest transcript），以及
`apk --version`/`apk add hello`/`hello`/`apk info`/`apk del` 的真实 guest 输出。

已验收的实测证据（截图在 `build/wasm-browser/`，产物不入库）：

| 目标 | 末行 | 说明 |
|---|---|---|
| `make check-wasm-core` | `PASS: wasm core` | c6os wasm 内核骨架 |
| `make check-wasm-load` | `PASS: wasm dynamic load` | 动态模块生命周期 |
| `make check-relay` | `relay-ok` | WS↔TCP 中继 + DoH + TLS/HTTP 200 |
| `make check-wasm-browser-offline` | `B0-OK` | 无 COOP/COEP 的静态站 + COI + SAB |
| `make check-wasm-browser-hi` | `B2-OK` | 浏览器里真实 `hi`（headless，真实回复） |
| `make check-wasm-browser-tui` | `B3-OK` | xterm TUI 帧 + CDP 键盘输入 `hi` + 真实回复 |
| `make check-wasm-pages` | `B4-OK` | `web/dist/` 在 `/c6os/` 子路径、无自定义头的 Pages 语义下跑通 TUI + 真实回复 |

真实回复示例（脱敏）：`Hi! What can I help you with today?`。

## 1. 本地跑起来

```sh
# 1) 首次：生成 17MB agent.wasm（复用 P1b 构建；产物在 build/，被 gitignore）
bash tools/wasm-probe/uya-full/run.sh

# 2) 生成静态站（当前部署路径：.github/workflows/pages.yml:56 跑的就是这条）
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist
# 站点根是 web/x64-alpine；本文件描述的 wasm32 页被 stage 到 full/ 下
# （build-x64-alpine.mjs:12-14,139）。`make wasm-pages` 仍存在，但生成的是
# 旧布局（wasm32 页在根），不要用它当部署步骤。

# 3) 起 Pages 语义服务器（子路径 /c6os/，不设 COOP/COEP）
node tools/wasm-browser/serve-pages.mjs --port 8080
# 浏览器打开 http://127.0.0.1:8080/c6os/
```

页面首次打开会：

1. 注册 service worker 补 COOP/COEP，自动 reload 一次，`crossOriginIsolated`
   变 true；
2. 若 localStorage 没有配置，弹 **设置面板**：relay URL、Base URL、Model、
   API key、API 类型；
3. 启动 Worker 里的 c6os + agent，渲染 TUI。直接输入 `hi` 回车。

本地 relay 与出网（开发）：

```sh
# 终端 A：relay（页面里填 ws://127.0.0.1:8787）
RELAY_PROXY=http://localhost:2334 node tools/ws-relay/relay-server.mjs --port 8787
```

`RELAY_PROXY` 让 relay 的出站 TCP 走本机代理 `localhost:2334`（仅开发/验收用；
生产 relay 通常直接出网）。DNS 由页面侧 DoH 解析，不依赖 relay 的 UDP。

## 2. 部署 relay（必须单独部署）

GitHub Pages 只返回静态文件，**不能**开 TCP 出口。页面需要另一个进程：

- 部署 `tools/ws-relay/relay-server.mjs` 到任意能出网的小主机 / 容器 /
  Cloudflare Worker / Deno Deploy（node 参考实现见 `tools/ws-relay/`，
  `README.md`/`PROTOCOL.md` 有协议与移植说明）。
- 用 TLS 反代暴露为 `wss://relay.example.com`；HTTPS 页面只能连 `wss://`
  （混合内容会被浏览器拦截）。
- 协议：`wss://relay.example.com/connect?host=<目标>&port=<目标端口>`，二进制帧
  与 TCP 字节流双向透传；relay **不终止 TLS**，看不到 API key/请求明文。

### 已部署的参考 relay（深圳，2026-11-30）

在 `sz.ersunfu.cn` 上部署了一份参考 relay（与旧的 c6sim SLIP 网关
`wss://wss.ersunfu.cn/ws` 无关，二者协议不兼容）：

- 公网入口：`wss://relay.ersunfu.cn/<TOKEN>`（页面设置里填这个完整值；
  `net-worker` 会自动再拼 `/connect?host=...&port=...`）。
- 健康检查：`https://relay.ersunfu.cn/<TOKEN>/health`。
- 原生客户端/脚本：`wss://relay.ersunfu.cn/<TOKEN>/connect?host=...&port=...`。
- 后端：`/opt/uya-relay/`（静态 Node 22 + `relay-server.mjs`/`netutil.mjs`），
  systemd `uya-relay.service` 只监听 `127.0.0.1:8795`；nginx
  `/etc/nginx/conf.d/relay.ersunfu.cn.conf` 用 `*.ersunfu.cn` 通配符证书做 TLS
  终止与 WebSocket 升级。
- 安全：URL 里是 128 位随机 token（不入库，页面只存 localStorage）；nginx 只
  转发带 token 的 `/connect`，并按 Origin 白名单（`https://c6lang.github.io`、
  `http://localhost:*`、`http://127.0.0.1:*`）限制浏览器来源，每 IP 最多 4 条
  隧道。token 泄漏时改 nginx 里的 token 路径并 `systemctl reload nginx` 即可
  轮换。
- 实测（2026-11-30）：`wss://…/<TOKEN>/connect?host=opencode.ai&port=443`
  → TLS 证书 `CN=opencode.ai` → `HTTP/1.1 200`；带允许 Origin 的握手 `101`，
  非白名单 Origin `403`。

## 3. 部署到 GitHub Pages

完整步骤见 [web/README.md](../web/README.md)。要点：

- **自动部署**：`.github/workflows/pages.yml` 在 push 到 `main` 时构建
  `web/dist` 并 force-push 到 `gh-pages` 分支；无内容变化时只打印
  `no page changes`。Actions 页面也可 `Run workflow` 手动触发。Pages 的
  Source 保持 **Deploy from a branch → gh-pages / (root)**；若改成 GitHub
  Actions，这个分支推送将不再被发布。
- 工作流从现有 `gh-pages` 复用 `wasm/c6os.wasm` 与 `wasm/uya-agent.wasm`
  （它们不在 main；17 MB agent 不能在 CI 重建）。只改 `web/` 会自动生效；
  内核/默认 agent 的 wasm 更新需要另行刷新 `gh-pages` 的 wasm 文件。
- 需要仓库允许 Actions `contents: write`，且 `gh-pages` 无阻止 force push
  的 branch protection。
- 手动回退：先 `node tools/wasm-browser/build-x64-alpine.mjs --root web/dist`
  （与 `.github/workflows/pages.yml:56` 同一条命令），把 `web/dist/`（含
  `.nojekyll`）推到 `gh-pages`；Settings 保持 branch/root。`make wasm-pages`
  仍存在，但它生成的是旧布局，不要用它回退。
- 必须带 `.nojekyll`（`web/dist/` 已包含）。
- 所有引用都是相对路径，支持项目页子路径；不要改成 `/wasm/...` 之类根路径。
- `web/dist/` 是构建产物（`web/.gitignore` 已排除），**不要提交 17MB wasm 到
  主分支历史**。
- 页面里的 relay URL 要填部署好的 `wss://...`。

## 4. 安全边界

- **API key 只在浏览器里**：用户手动输入，存 `localStorage`；不写进仓库、
  构建产物、URL、DOM 或 console。验收脚本在运行时 `source
  ~/opencode-suppurt.conf` 经 CDP 注入，日志只打印脱敏片段。
- relay 只转发 TLS 密文；但 relay 运营者仍能看到连接的目标 host/端口与流量
  时序——生产请用自己控制的 relay。
- 页面是公开静态站：不要提交任何 token；公共电脑使用后清 localStorage。
- `make check-wasm-secrets` 扫描仓库/页面/构建产物中的 key 形态（只报告前
  6 字符 + 长度）。

## 5. 已知边界（不阻塞 TUI `hi`）

- 浏览器没有进程：`fork/execve/waitpid/PTY/bwrap` 不可用，agent 的工具调用
  （shell、MCP、剪贴板 helper、web 会话子进程）会降级/报错；纯聊天与 TUI
  交互可用。
- 文件系统是内存 VFS（会话/工作区持久化有限；没有真 `/proc`、真 mkdir 语义）。
- `SIGWINCH`：初始尺寸通过 `TIOCGWINSZ` 正常；运行中改变窗口尺寸的自动重排
  尚未接（可后续用 SAB 尺寸事件 + 信号模拟补）。
- 目前只验证了 **Chromium 139**；Firefox/Safari 的 COI、JSPI/Atomics 行为未验。
- 首次加载 17 MB wasm + 35 MB C 的编译产物较大；Pages 单文件上限足够，但
  首屏等待明显。后续可用 `wasm-opt -Oz` 或分段懒加载优化。
- GitHub Pages 不能设 COOP/COEP，靠 service worker 补头并 reload 一次；极端
  缓存/隐私模式可能失败，页面会提示降级路径。