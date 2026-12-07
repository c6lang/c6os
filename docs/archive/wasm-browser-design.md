> **已归档（2026-12-07）**：本文件描述的是浏览器 / GitHub Pages 跑 TUI agent 的 B0–B4 设计稿 v0，现行文档是 [web/alpine/README.md](../../web/alpine/README.md)。

# 浏览器 / GitHub Pages 跑 TUI agent（设计稿 v0）

> 目标：在**纯静态**页面上运行 TUI 版 uya-agent —— c6os.wasm（Linux ABI 后端）+
> uya-agent.wasm 都在浏览器里执行，页面可直接部署到 **GitHub Pages**。
> 沿用上一阶段成果：`docs/wasm-backend-design.md`（c6os wasm 后端、动态装载、
> syscall 语义、真实 `hi` 请求已验收）。

## 0. 先说结论（两个硬约束）

1. **同步 syscall 需要阻塞**。uya-agent 的 C99 产物把 Linux syscall 编成同步
   `uya_syscallN(...) -> i64`，宿主 import 必须当场返回。浏览器主线程不能阻塞
   （`Atomics.wait` 禁用），所以 must-run-in：**专用 Web Worker + SharedArrayBuffer
   + `Atomics.wait`**。而 SAB 需要跨源隔离（COOP/COEP）；**GitHub Pages 不能设置
   自定义响应头** → 用 `coi-serviceworker` 方案：注册 SW、由 SW 给响应补
   `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy:
   require-corp`，然后 reload 一次启用。备选：Asyncify（`wasm-opt --asyncify`）
   或 Chrome JSPI，作为 COI 不可用时的降级。
2. **浏览器没有裸 TCP/DNS**。uya-agent 自带 TLS，它需要的是**字节流 socket**。
   浏览器只能 WebSocket/fetch。因此需要一个 **WebSocket ↔ TCP 中继服务**（与
   GitHub Pages 分离；可部署在 Cloudflare Worker / Deno Deploy / 任意小主机）。
   页面里 relay URL 可配置；本地验收用 node 中继。DNS 用 **DoH over fetch**
   （1.1.1.1/cloudflare-dns.com 支持 CORS），不再依赖 UDP 53。
   明确：**只靠 GitHub Pages 自身无法连外网**；页面静态托管可以，转发必须另有一个
   relay。这一点在验收与文档里都要写死。

## 1. 架构

```
浏览器页面（静态，GitHub Pages）
┌─────────────────────────────────────────────────────────────┐
│ 主线程: index.html + xterm.js + 设置面板(localStorage)       │
│   ↕ SAB 环形缓冲（键盘字节/终端输出/窗口尺寸/控制）           │
│ 专用 Worker: c6os.wasm + uya-agent.wasm + browser-host.js    │
│   ├─ 同步 syscall → import → 阻塞在 Atomics.wait              │
│   ├─ 异步代理（net worker 或主线程）:                          │
│   │    · socket/connect → WebSocket(relay) → TCP 隧道         │
│   │    · DNS → fetch DoH → DNS 应答（喂回 UDP sendto/recvfrom）│
│   │    · fs → 只读镜像 + tmpfs；可挂本机目录（见下文档）      │
│   └─ TTY: TCGETS/TCSETS 由内核记；TIOCGWINSZ 用宿主导入的     │
│      真实几何（SAB COLS/ROWS/RESIZE_SEQ → SIGWINCH）          │
└─────────────────────────────────────────────────────────────┘
                 │ wss://relay/connect?host=opencode.ai&port=443
                 ▼
        WebSocket↔TCP 中继（独立部署）
```

- 动态装载保持现状：c6os.wasm 的 `c6os_module_load/start/step/exit` 装载
  uya-agent.wasm；agent 的 `env.uya_wasm_syscall` 转发到 `lx_syscall_wasm`。
- 跨线性内存拷贝复用 node 阶段的约定（scratch 区 + `memcpy`）。
- TUI 的终端仿真在页面侧：xterm.js（MIT，vendor 进静态站）或自研最小 ANSI。

## 2. 分解与验收（每步可独立复现）

| 任务 | 内容 | 验收命令 / 期望 |
|---|---|---|
| **B0** 静态页 + COI + Worker/SAB | `web/index.html`、`web/coi-serviceworker.js`、`web/host-worker.js`；普通 HTTP（无 COOP/COEP）下 SW 生效、SAB 可用；离线跑 c6os+agent（虚拟 FS、无网络）到首个 syscall / `--tui-demo` 输出 | `make check-wasm-browser-offline` → chromium headless 抓到 `B0-OK` |
| **B1** WebSocket↔TCP 中继 + DoH | `tools/ws-relay/`：node WS 服务器按连接桥到 TCP；协议文档；DoH 解析器 | `make check-relay` → node 客户端经 WS 对 `opencode.ai:443` 完成 TLS 握手/HTTP 响应，末行 `relay-ok` |
| **B2** 浏览器网络接入 | 把 B1 的 WS 客户端与 DoH 接进 `web/host-worker.js`；跑真实 uya-agent 一次性 `hi`（headless，无 TUI） | `make check-wasm-browser-hi` → 真实非空 LLM 回复，脱敏日志 |
| **B3** TUI 页面 | xterm.js 渲染 + 键盘输入 + TIOCGWINSZ/resize；`--tui` 起屏；输入 `hi` 回车拿到回复 | `make check-wasm-browser-tui` → 屏幕快照/文本断言含回复 |
| **B4** GitHub Pages 打包 | `make wasm-pages` → `web/dist/`（index+SW+wasm+xterm+配置）；用"Pages 语义"静态服务器（无自定义头、缓存头）验收；部署文档 | `make check-wasm-pages` → 从 `web/dist/` 加载 TUI 并跑通 `hi` |
| **B5** 文档与安全 | API key 只存浏览器 localStorage、不入库；relay 部署说明；已知边界（无 fork/exec、无 PTY、无真 FS） | `docs/wasm-browser.md` 评审 + 仓库 secret 扫描 |

## 3. 风险与对策

- **COI 在 GitHub Pages 的可靠性**：coi-serviceworker 首次加载要 reload；SW 更新
  有缓存窗口。对策：页面显示"正在启用隔离"状态，失败时提示降级路径（JSPI/Asyncify）。
- **relay 是单点**：必须由用户部署；提供 Cloudflare Worker 与 node 两种实现。
  relay 只看到 TLS 密文，不接触明文/密钥。
- **API key 暴露面**：只存 localStorage、只发送到 opencode.ai（经 TLS 隧道）；
  页面不写入 URL/日志；文档提示公共电脑风险。
- **TUI 依赖的 syscall**：`ioctl`（TCGETS/TCSETS/TIOCGWINSZ/TIOCSWINSZ）、`read`
  阻塞、`poll`、`futex`、`epoll`；页面侧用 SAB 事件实现。**窗口尺寸不是模拟值**：
  `TIOCGWINSZ` 由内核通过 `c6_wasm_winsize_rows/cols/seq` 三条宿主导入读页面的
  SAB（`COLS`/`ROWS`/`RESIZE_SEQ`），宿主 resize 变成 `SIGWINCH`；旧行为是写死
  80×24，TUI 的对话框按错误的列数排版、边框缺右边（见
  `docs/c6os-linux-abi.md` §5.1 与 `web/x64-alpine/tests/check-winsize-node.mjs`）。
  若 agent 启 TUI 时依赖 fork/exec（web 模式有，TUI 模式应无），先 stub 并在 UI
  显示"工具不可用"。
- **17MB wasm**：Pages 单文件上限足够；首屏下载慢 → service worker 缓存 +
  显示进度；`wasm-opt -Oz` 可选优化。
- **无真文件系统**：会话/工作区用 OPFS 或 IndexedDB；`/etc/resolv.conf`、
  `/etc/hosts` 等用虚拟文件喂给 agent。要让客机直接读写**用户的真实目录**，
  x64-alpine 页面已经支持把浏览器里 `showDirectoryPicker()` 选中的目录挂在**任意挂载点**
  （默认 `/host`，HUD 里可改，`/proc/mounts` 与 `df` 都跟着走）（File System Access API，
  同步 syscall 用 SAB + Atomics 桥接异步句柄调用）：
  见 `docs/x64lang-host-dir-mount.md`。

## 3.9 验收结果（B0–B4，实测）

| 目标 | 末行 | 证据 |
|---|---|---|
| `make check-wasm-browser-offline` | `B0-OK` | 无 COOP/COEP 的静态站，coi-serviceworker 补头后 `crossOriginIsolated=true`、SAB 可用、`Atomics.wait` 15 次 |
| `make check-relay` | `relay-ok` | WS↔TCP echo、并发 Duplex、DoH 解析、经 relay 的 TLS CN=opencode.ai + HTTP 200 |
| `make check-wasm-browser-hi` | `B2-OK` | 真实 agent 生命周期 + `SOCKET/CONNECT/SEND/RECV`，真实回复 `Hi! What can I help you with today?` |
| `make check-wasm-browser-tui` | `B3-OK` | xterm 120×36 TUI 首帧、CDP 键盘输入 `hi`（inHead 0→3）、真实回复、截图 `build/wasm-browser/tui.png` |
| `make check-wasm-pages` | `B4-OK` | `web/dist/` 在 `/c6os/` 子路径、无自定义头 Pages 语义下首跑弹设置面板、注入配置后 TUI + 真实回复、截图 `build/wasm-browser/pages.png`、secret 扫描干净 |

使用/部署/安全/已知边界见 [wasm-browser.md](../wasm-browser.md)。

## 4. 明确不做

- 在页面里跑 fork/exec 子进程、PTY、bwrap 沙箱（浏览器没有进程）。
- 要求 GitHub Pages 提供 COOP/COEP 或 TCP 出口（静态托管做不到）。
- 修改 uya-agent / Uya 编译器源码（继续走生成的 C 后处理与 shim）。