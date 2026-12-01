# web/ — 浏览器 Pages 站点（Alpine TTY 根页面 + 旧 TUI）

这个目录是 c6os wasm Linux ABI 后端的浏览器前端。GitHub Pages 的根页面
（`index.html`）是 **wasm Alpine BusyBox + apk TTY**：预构建的 wasm 基础用户态
（源码和生成资产在 `web/alpine/`），包含 43 个 BusyBox applet、真实的
`apk-tools 2.14.13-r0`（wasm32）和本地 `/repo/wasm` 仓库；它不是官方完整
Alpine，也不是模拟器。原有的 uya-agent TUI（真实 `uya-agent.wasm` 约 17 MB
在专用 Worker 里跑 `--tui`）保留在 **`agent.html`**。

两个页面都用 xterm.js 渲染，键盘/终端字节通过 SharedArrayBuffer 与 Worker
往返。所有页面内引用都是相对路径，可在项目页子路径
`https://<user>.github.io/<repo>/` 下工作，不依赖 `/wasm/` 之类的根路径
alias，也没有 CDN。

`make wasm-pages` 会把站点装配到 **`web/dist/`**（已由 `web/.gitignore` 排除，
不要提交构建产物）：

```text
web/dist/
  index.html                  Alpine TTY 页面（来源 web/alpine/index.html）
  alpine-page.js              Alpine 页面 xterm + SAB 驱动
  alpine-worker.bundle.js     Worker：真实 linux-host/vfs + 43 applet + apk 完整镜像
  tty-layout.mjs              页面/Worker 共用的 SAB 布局
  image.json                  Alpine 镜像清单（目录/文件/symlink + apk/repo 元数据 + sha256）
  image/**                    清单里的普通文件（busybox、usr/bin/apk、etc/apk、lib/apk/db、repo/wasm）
  agent.html                  旧 uya-agent TUI 页面（来源 web/index-tui.html）
  tui.js                      旧 TUI 的 xterm + SAB 页面侧逻辑
  config.js                   构建时生成的 __B3_DEFAULTS__（默认 {}，旧 TUI 使用）
  host-worker.js              旧 TUI：c6os.wasm + uya-agent.wasm 执行体
  net-worker.js               旧 TUI：WebSocket relay + 浏览器 DoH（嵌套 Worker）
  coi-serviceworker.js        补 COOP/COEP，启用 SharedArrayBuffer
  vendor/xterm/{xterm.js,xterm.css,LICENSE,VERSION}
  wasm/c6os.wasm              build/wasm-load/c6os.wasm
  wasm/uya-agent.wasm         build/wasm-probe/uya-full/agent.wasm（只复制，不重编）
  .nojekyll                   关闭 GitHub Pages 的 Jekyll 处理
```

所有页面内引用都是相对路径（`./alpine-page.js`、`./tui.js`、`vendor/...`、
`wasm/...`）；Alpine `image/**` 只随站点提供普通文件，applet symlink 由
`image.json` 描述，不落地成实体文件。

## 构建

```sh
make wasm-pages
```

- 只复制 `build/wasm-load/c6os.wasm` 和 `build/wasm-probe/uya-full/agent.wasm`；
  后者缺失时目标会先执行一次 `bash tools/wasm-probe/uya-full/run.sh`（只读复用
  P1b 构建，不会每次重编 17 MB）。
- Alpine 资产（`web/alpine/index.html`、bundle、`image.json`、`image/**`）
  是已提交的预构建产物，本构建只复制、不重编；构建前会校验 `image.json`
  里每个文件（`bin/busybox`、`usr/bin/apk`、`repo/wasm/**` 等）的字节数/
  sha256，失败时不会清空旧 `web/dist/`。资产源头是
  `bash tools/wasm-alpine-image/build-image.sh` →
  `node tools/wasm-alpine-pages/browser/build.mjs` →
  `node tools/wasm-alpine-pages/browser/install-web.mjs`。
- `web/index-tui.html` 始终输出为 `agent.html`，旧 TUI 能力不随根页面切换而
  删除。
- 目标可重复执行，结果幂等（构建前清空 `web/dist/`）。
- 页面源码里没有 API key；密钥只在浏览器运行时输入。

Alpine 根页面可以单独做无浏览器验收：

```sh
make wasm-pages
node tools/wasm-browser/check-pages-alpine.mjs --root web/dist
# 末行：PASS: Alpine Pages layout
```

它会检查根 `index.html` 是 Alpine TTY 页、资源全部相对、页面/Worker/
`tty-layout` 的 `ASSET_VERSION` 一致、`image.json` 中 busybox/apk/
`repo/wasm` 的字节数/sha256 与实体一致、`etc/apk/arch=wasm32`、
`agent.html` 存在，并用本地 HTTP server 取 `/`、bundle、`image.json`、
busybox、apk、repo index/package、`agent.html` 均为 200。

完整 TUI 验收（GitHub Pages 语义：无 COOP/COEP 自定义头、无根路径 alias、
未知路径 404）：

```sh
make check-wasm-pages
```

它会用 `tools/wasm-browser/serve-pages.mjs` 在 `http://127.0.0.1:<port>/c6os/`
提供 `web/dist/`，起本地 relay（出网默认经 `http://127.0.0.1:2334`，可用
`RELAY_PROXY` 覆盖），source `~/opencode-suppurt.conf` 后经 CDP 把配置注入
**localStorage**；验收导航到 `/c6os/agent.html`（根 `/c6os/` 现在是 Alpine
TTY），验证「缺配置先弹设置面板」、COI 生效、TUI 首帧、`hi` + 回车后的真实
回复（非 mock），截图 `build/wasm-browser/pages.png`，并扫描 `web/dist/` 与
页面源码无 API key 模式。成功末行是 `B4-OK`；外部不可达时打印
`SKIP: no egress (...)` 并以 0 退出。

手动本地预览：

```sh
make wasm-pages
node tools/wasm-browser/serve-pages.mjs --port 8080
# 根页面（Alpine TTY）：http://127.0.0.1:8080/c6os/
# 旧 uya-agent TUI：  http://127.0.0.1:8080/c6os/agent.html
```

## 预置 relay（可选）

旧 TUI 页（`agent.html`）首屏可以预填站点内置的 relay/Base URL/Model，让用户
**只填 API key**；Alpine 根页面不使用 `config.js`，它没有 relay/API 配置。
默认值在构建时用环境变量注入，不写进源码：

```sh
PAGES_RELAY_URL='wss://relay.ersunfu.cn/public' \
PAGES_BASE_URL='https://opencode.ai/zen/go/v1/' \
PAGES_MODEL='hy4-flash-free' \
make wasm-pages
```

- 支持的变量：`PAGES_RELAY_URL`、`PAGES_BASE_URL`、`PAGES_MODEL`、
  `PAGES_API_TYPE`。relay 接受 `ws://`、`wss://`、`http://`、`https://`
  绝对 URL，base 只接受 `http://` / `https://`；任何包含空白或换行、或无法
  解析/协议不符的值都会让构建 **exit 1**，且在清空 `web/dist/` 之前就失败。
- 非空值会写进 `web/dist/config.js`：
  `window.__B3_DEFAULTS__ = Object.freeze({relayUrl, baseUrl, model, apiType})`；
  没有设置环境变量时内容是 `{}`。构建日志只打印
  `defaults: relay=… base=… model=… apiType=…`，从不打印 key。
- 页面里显式配置优先：URL query / `window.__B3_CONFIG__` / localStorage
  中的显式值大于构建默认值；显式 relay 为空时才回退到内置 relay。
- 设置面板会自动预填内置 relay/base/model，relay 输入框也接受裸域名
  （如 `relay.ersunfu.cn/public`）或 `https://…`，页面会归一化成 `wss://…`；
  粘贴完整的 `/connect?host=…&port=…` URL 也可以，页面会剥掉 `/connect`
  和 query，避免拼两次。
- **API key 绝不预置**：`config.js` 里只有公开的 relay/base/model/apiType，
  key 仍由用户在本机 localStorage 输入。公开的 `/public` 入口
  （例如 `wss://relay.ersunfu.cn/public`）是**限流 + Origin 白名单**的
  演示用出口，**不是认证**：不要把它当私有 relay，滥用时可直接在服务器
  下线该 location。
- 不设置这些变量时，构建和部署行为与原来完全一致。

## 部署到 GitHub Pages

GitHub Pages 只做静态托管：**页面可以放在 Pages，relay 必须单独部署**（见下节）。
推荐用独立的 `gh-pages` 分支部署，避免把 17 MB 构建产物混进主分支历史。

### 方式 A：push `main` 自动部署（推荐）

`.github/workflows/pages.yml` 在每次 push 到 `main`（也支持 Actions 页面
`Run workflow` 手动触发）时自动构建并发布：

1. checkout `main`，从**已发布的 `gh-pages` 分支**取出
   `wasm/c6os.wasm` 和 `wasm/uya-agent.wasm`（这两个二进制不在 main，
   17 MB 的 agent 需要 Uya 编译器，CI 不重建）；
2. 运行 `node tools/wasm-browser/build-pages.mjs --root web/dist`；
3. 把 `web/dist` 推到 `gh-pages` 分支；如果内容没有变化，日志打印
   `no page changes` 且不产生空提交。

工作流内置的公开默认值（与线上页面一致，可在一个地方改）：

```yaml
PAGES_RELAY_URL: https://relay.ersunfu.cn/public
PAGES_BASE_URL: https://opencode.ai/zen/go/v1/
PAGES_MODEL: hy4-flash-free
```

没有 API key；页面仍由用户在本机 localStorage 填写。

约束：

- 仓库 Actions 必须允许 `contents: write`，且 `gh-pages` 不能被 branch
  protection/ruleset 阻止 force push；
- Pages 的 Source 必须保持 **Deploy from a branch → gh-pages / (root)**。
  如果切成 **GitHub Actions**，workflow 仍会推 `gh-pages`，但 Pages 不会
  再发布该分支；
- 工作流**复用已发布 wasm**：只改 `web/` 或构建脚本会自动生效；如果内核/
  默认 agent 的 wasm 变了，需要先在本地 `make wasm-pages` 并用同一套流程
  更新 `gh-pages` 的 `wasm/`，CI 不会重建它们；
- 首次从手工部署切换过来时，Git 可能因文件 mode 差异产生一次
  mode-only 提交（内容不变），之后无变化时不再提交。

### 方式 A2：手动 gh-pages 分支（CI 不可用时的回退）

```sh
make wasm-pages

# 在仓库外准备一份只含静态页面的目录
rm -rf /tmp/c6os-pages
cp -a web/dist /tmp/c6os-pages
cd /tmp/c6os-pages
git init -q
git add -A
git commit -qm "deploy c6os wasm agent"
git push -f git@github.com:<user>/<repo>.git HEAD:gh-pages
```

然后在仓库 **Settings → Pages**：

- Source: **Deploy from a branch**
- Branch: **gh-pages**，目录 **/ (root)**
- 保存后访问 `https://<user>.github.io/<repo>/`

`.nojekyll` 已经是 `web/dist/` 的一部分，部署时要一起推送；否则 Pages 会走
Jekyll，可能忽略/改写文件。

### 方式 B：main 分支的 `/docs`

```sh
make wasm-pages
rm -rf docs-pages
cp -a web/dist docs-pages   # 再按仓库约定把内容放到 main:/docs
git add docs && git commit -m "deploy c6os wasm agent to Pages"
git push
```

Settings → Pages → Source: Deploy from a branch → Branch: **main** / 目录
**/docs**。

注意：本仓库的 `docs/` 放着设计文档，**不要**直接把 `web/dist/` 覆盖上去；
`/docs` 方式更适合独立部署仓库或专门放站点的分支。若必须在本仓库使用
`main:/docs`，请先确认不会覆盖已有文档（例如改名/迁移后再启用 Pages）。

### 为什么 relay 不能放在 Pages

浏览器的页面没有裸 TCP/DNS 出口，而 uya-agent 自带 TLS、需要一条**字节流
socket**。`net-worker.js` 因此通过 WebSocket 连接一个独立部署的
**WebSocket ↔ TCP 中继**（`tools/ws-relay/relay-server.mjs`），协议见
`tools/ws-relay/PROTOCOL.md`。GitHub Pages 只返回静态文件，不能运行这个进程，
也不能设置 TCP 转发。

- relay 部署在任意可出网的小主机 / Cloudflare Worker / Deno Deploy 上，
  用 TLS 反代暴露成 `wss://relay.example.com`；HTTPS 页面只能用 `wss://`
  （混合内容会被浏览器拦截）。
- relay 只转发 TLS 密文，**不终止 TLS、看不到 API key 和请求明文**。
- 在页面右上角 **设置** 里填 relay URL；本地验收用 `ws://127.0.0.1:8787`。
  构建时的 `PAGES_RELAY_URL` 只是把它预填到设置面板。
- DNS 由浏览器用 DoH（`cloudflare-dns.com` / `1.1.1.1`，两者都带 CORS）解析，
  不需要 relay 转发 UDP 53。

### 子路径与跨源隔离（COI）

- 站点在 `https://<user>.github.io/<repo>/` 这种**项目页子路径**下运行：
  所有资源相对引用，Service Worker 用 `new URL('./', location.href)` 计算
  scope（`/<repo>/`），不要加 `<base href="/">` 或硬编码 `/wasm/`。
- GitHub Pages **不能**发送 `Cross-Origin-Opener-Policy` /
  `Cross-Origin-Embedder-Policy`，而 `SharedArrayBuffer` 需要跨源隔离。
  `coi-serviceworker.js` 先注册、由 SW 给同源响应补这两个头，然后整页
  reload 一次；第二次加载 `crossOriginIsolated === true` 后才启动 wasm。
  首次访问出现一次自动刷新是正常的。
- 如果浏览器禁用 Service Worker、隐私模式或策略阻止注册，页面会停在
  `WAIT_COI`/报错，不会假装成功。
- 部署新版本后如果仍是旧页面，强刷一次或清除该站点的 Service Worker 缓存
  （DevTools → Application → Service Workers → Update/Unregister）。
- 未知文件返回 404 是 Pages 语义；不要依赖 relay 之外的服务器路由。

## API key 与安全

- 设置面板的 **Relay URL / Base URL / Model / API key / API 类型** 只写入当前
  站点源的 `localStorage`（键名 `c6os.pages.config`）。
- 页面不会把 key 写进 URL、console、DOM 文本或构建产物；构建时的
  `PAGES_*` 只接受公开的 relay/base/model/apiType，没有 key 变量。
  `config.js` 即使预置了默认值也不含 secret。
- 已保存 key 时密码输入框保持为空，留空提交表示沿用原值；Worker 发布诊断前
  会再次脱敏。
- 清除站点数据（DevTools → Application → Storage → Clear site data）即可删除。
- 同一浏览器配置文件/同源页面的脚本可以读到 localStorage 里的 key。公共电脑、
  共享浏览器配置或不可信的第三方脚本环境下不要保存真实 key。
- relay 看不到明文 key；但**浏览器到 LLM API 的 TLS 由页面内的 agent 完成**，
  key 只发往你配置的 Base URL。请自行确认 Base URL 可信。

## 已知边界

- 没有 fork/exec、PTY、真实文件系统：agent 的会话/工作区走内存 VFS
  （`/home/user`、`/etc/resolv.conf`、`/dev/null` 等由 `host-worker.js` 提供）。
- 浏览器没有 UDP/DNS：DoH 结果由 `net-worker.js` 重编码成 DNS wire 应答。
- 17 MB 的 `uya-agent.wasm` 首次下载较慢；Pages 单文件上限足够，但请耐心等待
  首帧。构建/验收超时可用 `B4_TIMEOUT_MS`、`B4_REPLY_TIMEOUT_MS` 调大。
- 出口不可达（relay 连不上 / DoH 被挡 / 配置缺失）时验收打印
  `SKIP: no egress (...)`，不会用 mock 回复冒充成功。

## 许可证与 NOTICE（部署）

`web/dist/` 除了页面、`image/**` 和 `wasm/**`，还会发布一个**站点根静态
目录 `licenses/`**（来源 `web/alpine/licenses/`，由
`tools/wasm-browser/build-pages.mjs` 原样复制）：

```text
web/dist/licenses/
  NOTICE.md
  BusyBox-GPL-2.0.txt
  apk-tools-GPL-2.0.txt
  apk-tools-libfetch-BSD.txt
  musl-MIT.txt
  zlib.txt
  hello-MIT.txt
  c6os-Apache-2.0.txt
```

- `licenses/` **不是 guest 镜像文件**：不要把它写进 `image.json`，也不要
  放进 `image/**`。`check-pages-alpine.mjs` 会断言 `image.json` 没有把
  `licenses/` 当成 guest 条目。
- Alpine 根页面 footer 有 `licenses/` 短链接（`./licenses/NOTICE.md`），
  不影响终端输入。
- 构建前会校验 8 个许可证/NOTICE 文件存在（>= 500 B），构建后按 sha256
  校验复制结果；`check-pages-alpine.mjs` 还会检查页面链接、GPL/MIT/Zlib/
  Apache 文本和 NOTICE 里的真实 pin。
- 完整合规说明（组件 pin、版权、GPL-2.0 源码获取与书面 offer、法律审查
  边界）见 [`../docs/wasm-alpine-licensing.md`](../docs/wasm-alpine-licensing.md)。
- 上游版权不因编译成 wasm 而改变；本镜像是**非官方 Alpine**，不是法律
  意见，商业分发前请做独立法律审查。
