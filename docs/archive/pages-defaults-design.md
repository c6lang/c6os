> **已归档（2026-12-07）**：本文件描述的是GitHub Pages 预置 relay（用户免填 wss）设计，现行文档是 [docs/wasm-alpine-pages-design.md](../wasm-alpine-pages-design.md)。

# GitHub Pages 预置 relay 设计（用户免填 wss）

## 目标

把 `web/dist` 部署到 `https://c6lang.github.io/c6os/` 后：

- 用户首次打开页面时，relay URL 已经预填为站点内置值，不需要手填
  `wss://…`；设置面板只要求填 API key（Base URL / Model 也可预置）。
- 如果用户自己粘 `relay.ersunfu.cn`、`https://relay.ersunfu.cn` 或
  `wss://relay.ersunfu.cn`，页面都归一化成合法 WebSocket URL。
- relay 仍在 Pages 之外（GitHub Pages 没有 TCP 出口），页面通过
  `wss://relay.ersunfu.cn/public/connect?...` 访问深圳 relay 的**无 token
  公开入口**；该入口只接受 GitHub Pages / localhost 的 Origin，并按 IP 限流。
- 构建产物和仓库里都不出现 API key；公开 relay 路径也不含密钥。

## 分解

1. `tools/wasm-browser/build-pages.mjs`
   - 新增环境变量 `PAGES_RELAY_URL`、`PAGES_BASE_URL`、`PAGES_MODEL`、
     `PAGES_API_TYPE`。
   - 校验非空 URL 的协议；生成 `web/dist/config.js`：
     `window.__B3_DEFAULTS__ = Object.freeze({relayUrl, baseUrl, model, apiType})`。
   - 把 `config.js` 纳入 Pages 文本扫描（不得含 key、CDN、绝对根路径）。
2. `web/config.js`（新增默认空壳）+ `web/index-tui.html` 引入。
3. `web/tui.js`
   - `normalizeRelayUrl()`：裸主机自动补 `wss://`，`https://`→`wss://`，
     `http://`→`ws://`，保留路径，去尾部斜杠。
   - 读取 `window.__B3_DEFAULTS__`；无 query/injected/stored 配置时作为默认；
     stored 里 relay 为空时也回退到默认。
   - 设置面板预填默认 relay/base/model/apiType；用户只需填 key。
   - `panelFromForm` 保存归一化后的 relay。
4. 服务端（深圳，不属仓库代码）
   - nginx 增加 `/public/connect` + `/public/health`：无 token，Origin 白名单
     （`https://c6lang.github.io`、localhost/127.0.0.1），每 IP 2 条连接、
     2 r/s + burst 5，仍只监听 `127.0.0.1:8795`。
5. 发布
   - **自动**：`.github/workflows/pages.yml` 在 push `main` 时构建
     `web/dist` 并 force-push 到 `gh-pages`（也可在 Actions 页面手动
     `Run workflow`）；无变化时打印 `no page changes`，不产生空提交。
     工作流内置公开默认值（relay/base/model），并从现有 `gh-pages`
     复用两个 wasm 二进制（它们不在 main，CI 不重建 17 MB agent）。
   - 前提：Actions 允许 `contents: write`；`gh-pages` 无阻止 force push 的
     保护；Pages Source 保持 **branch: gh-pages / (root)**。若改成
     **GitHub Actions**，分支推送不再被发布。
   - 手动回退：`PAGES_RELAY_URL=wss://relay.ersunfu.cn/public ... make wasm-pages`，
     把 `web/dist` 推到 `gh-pages`。
   - 用真实浏览器从 `https://c6lang.github.io/c6os/` 打开，注入 API key，
     跑 `hi` 验证；不把任何 token/key 写进 gh-pages。

## 验收

- `node tools/wasm-browser/build-pages.mjs` 生成 `config.js`，内容只含公开
  URL；传非法 URL 时构建失败。
- `make check-wasm-pages` 仍通过（未设置默认 build 时行为不回归）。
- 线上 Pages 首屏：service worker/COI 生效，设置面板 relay 已预填，只填 key
  即可启动；输入裸 `relay.ersunfu.cn` 能被归一化。
- 浏览器经 `/public/connect` 到 TLS `CN=opencode.ai` 取到 HTTP 200；非白名单
  Origin 403；无 Origin 403（公开入口）。
- gh-pages 分支无 `oc_sk_*` / `UYA_AGENT_API_KEY` / token 路径。

## 风险

- 公开 relay 是真实 TCP 出口：Origin 可被非浏览器伪造，必须保留 nginx 限流
  和超时；不要把它当认证。泄漏/滥用时可直接下线 `/public` 位置。
- GitHub Pages 不能发 COOP/COEP，仍依赖 `coi-serviceworker.js` 的一次自动
  reload；Service Worker 缓存可能让新版本延迟生效，验收时用无痕/清缓存。
- 17 MB agent.wasm 首载慢；Pages 单文件上限满足。
- API key 不能预置（公开页面等于泄漏），仍由用户在本机 localStorage 保存。