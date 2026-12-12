# W 线接口契约 v2（normative，施工用）

> 配套设计：[wasm-page-gui-wayland.md](wasm-page-gui-wayland.md)。本文只规定**跨里程碑的接缝**。
> **v2 变更（22:35）**：上一轮会话已在两个遗留 worktree 里留下**两份可运行的 RED 测试**，它们比本文 v1 的 link 设计更干净，**现在以这两份测试为 normative 规格**；v1 的 link/onData/inject 方案作废。
> - W1 规格测试：`.git/dsh-worktrees/session-4081f54d-39e2-45d9-a371-09f68277/web/x64-alpine/tests/check-wayland-sys-node.mjs`（20KB，已实测：在当前 adapter 上 FAIL 12 项 = 正确 RED）
> - W2 规格测试：`.git/dsh-worktrees/session-8f4b5fea-8adf-4ade-8492-9cdbc7cd/web/x64-alpine/tests/check-wayland-server-node.mjs`（18KB，已实测：`ERR_MODULE_NOT_FOUND` on `web/x64-alpine/web/wayland-server.mjs` = 正确 RED）
> - native golden：`web/x64-alpine/tests/fixtures/wl-demo-trace.json`（native c6wl↔wl_demo 抓的 byte-exact 报文，见 §5）
>
> 采用方式：**用 bash `cp` 把对应测试原样拷进你自己的 worktree**，先跑一遍确认它按预期红，再实现到绿。测试里的断言不许放松；若某条断言与 `user/c6wl/c6wl.c` 真值冲突，改测试并在提交信息里写清证据行号。

## 1. 文件归属与并行纪律

| 里程碑 | 拥有文件 | 禁止 |
|---|---|---|
| W1 | `web/x64-alpine/web/adapter.mjs`、`web/x64-alpine/tests/check-wayland-sys-node.mjs`、`tools/ci/run-node-suites.mjs` | wayland-server.mjs、page.js、worker.js、image/ |
| W2 | `web/x64-alpine/web/wayland-server.mjs`、`web/x64-alpine/tests/check-wayland-server-node.mjs`、（可选）`web/x64-alpine/tests/fixtures/*.json`、`tools/ci/run-node-suites.mjs` | adapter.mjs、page.js、worker.js |
| W3 | `page.js`、`worker.js`、`check-gui-page-node.mjs`（把 W1+W2 接起来，不改两者语义） | — |
| W4 | lift + 分发 + E2E | — |

- **每个 worker 在自己的 worktree 里写**（`pwd` 确认；`/media/winger/_dde_data/c6wk/c6os/.git/dsh-worktrees/session-XXXXXXXX/`）。写到自己 worktree 之外会被拒——不要绕，也不要用绝对路径写。
- `tools/ci/run-node-suites.mjs`：只在 `SUITES` 数组末尾 `];` 前**追加**自己的条目（照 `check-wayland-sys-node` 那条的字段风格：`{ id, file, args, env, why }`，`id` 用测试文件名本身，如 `check-wayland-server-node`）。不许重排、不许改动别人区域。
- 汇报里必须写明自己的 `pwd`，owner 负责 merge，**worker 不跑 git**。

## 2. W1 normative：adapter 的客户端通路

`rt.waylandEndpoints`（数组，全局）与 `proc.waylandEndpoints`（该进程的），一个 wayland 连接一个 endpoint 对象：

```js
ep = { path, fd, end /* = 1 */, readable(), read(len) -> Uint8Array,
       write(bytes) -> n, takeFd() -> { fd, pid, va, len } | null,
       sendFd({ fd, pid, va, len }) -> true }
```
- `path` = 命中的 wayland 路径（默认 `/run/user/0/wayland-0`，可由 `options.waylandPath` 覆盖）；`fd` = 客户端侧 guest fd；`end` 固定 1（服务端侧）。
- guest `write()` → `ep.read()` 能取到字节；`ep.write()` → guest `recv()` 能取到；不命中 path 的 AF_UNIX connect → `-ECONNREFUSED`；endpoint 不依赖任何注入工厂（**W1 不 import wayland-server.mjs**，服务端由 W3 在 worker 侧挂上）。
- `proc.shmMaps`：**数组**，元素 `{ fd, va, len, off, pid }`，由 `mmap(MAP_SHARED, memfd)` 注册、`munmap` 注销；`memfd_create(319)` + **`ftruncate(77)`**（不是 76/285）建 `{pid, fd, name, size}` 记录，无 backing store。
- `SCM_RIGHTS`：`sendmsg` 的 cmsg fd → 该方向 fd 队列，`ep.takeFd()` 按序弹出（取空返回 `null`）；`ep.sendFd(rec)` → guest `recvmsg` 从 control buffer 读回。非 pair fd 保持 `-EOPNOTSUPP`。
- `socket(41)` AF_UNIX+SOCK_STREAM 走 adapter fd（不进 kernelCall）；`sched_yield(24)` 返回 0。
- 诚实边界不变：`bind/listen/accept` 仍内核拒绝；非 AF_UNIX、SOCK_DGRAM 行为一字不改；`MFD_ALLOW_SEALING` 忽略。
- socketpair 既有语义（BusyBox wget https 依赖）**零退化**：`sockopt`、`pipe2`、`shell-netfs` 三条 suite 必须仍然绿。

## 3. W2 normative：`wayland-server.mjs`（传输无关内核）

```js
const server = createWaylandServer({ width, height });   // 无 socket / 无 fd / 无像素
const c = server.attachClient();                          // { id, push(bytes, fdTokens), poll() -> Uint8Array[] }
c.push(clientMsgBytes, [fdToken, ...]);                   // 入：客户端字节 + 附带的 fd 令牌（不透明整数）
const outChunks = c.poll();                               // 出：待写给客户端的报文（每次调用取空）
server.postMotion(x, y, ...); server.postButton(...); server.postKey(key, state); server.postResize(w, h);
```
- **零依赖**：不 import adapter、不用 DOM/Worker/node 专属 API；一个 `import` 就能在 node 跑。
- 全局表：node 测试口径 = **5 条**（compositor v1/…）按序：`[1 wl_compositor 4] [2 wl_shm 1] [3 wl_seat 5] [4 wl_output 3] [5 xdg_wm_base 2]`；`wl_shm.format` 先 ARGB8888 后 XRGB8888。native c6wl 还会多播 subcompositor/data_device_manager/activation 三条（见 §5 golden）——**node 测试以 5 条为准**，golden 里的差异作为已知偏差记录，不改测试。
- id 由客户端选（bind 时新对象用客户端传的 id：3/4/5/6/7…），服务端只保证从 3 升序分配的语义与 c6wl 一致。
- `wl_callback.done` 之后必须跟 `wl_display.delete_id(callback)`；buffer release 时机、`configure` 成对（toplevel 先、xdg_surface 带 serial 后）、`ack_configure`、seat v5 后 `pointer.enter` 紧跟 `pointer.frame`（size=8 无参数）、pointer 坐标 16.16 定点、`postResize` 给每个 toplevel 重发 configure 对（`10.0 9.0`）—— 全部以测试断言为准。
- 像素：服务端**不读内存**。commit 时把 `bufferToken` 记在对象上，W3 经 `shmMaps` 把 token→`(pid, va, len)` 再采样。若 W3 需要"本帧被 commit"的通知点，允许**只增不改**地在 `createWaylandServer(opts)` 加 `opts.onCommit({ clientId, bufferToken, w, h })`，且**不得改变 poll() 输出的任何字节**（测试的 eqWire 断言是硬边界）。
- 输入：`get_pointer`/`get_keyboard` 之后才有 enter/key；wl_demo 不建 keyboard/pointer，所以输入路径由测试自建客户端覆盖。

## 4. W3：每 app 一个 canvas（page = 窗口管理器）

- `worker.js`：起 adapter 时**同时**装 W1 的 endpoint 与 W2 的 server：`connect` 产生 `ep` → `server.attachClient()`；一个泵循环 `while (b = ep.read(n)) c.push(b, fds)` + `for (out of c.poll()) ep.write(out)`；`ep.takeFd()` 的 fd 令牌 → 该进程 `shmMaps` 查 `(pid,va,len)` 得到 guest 内存视图，`onCommit` 时**同步拷进** per-toplevel 双缓冲 SAB ring（`memory.grow` 会让视图失效，绝不缓存）。
- `page.js`：`xdg_toplevel` ↔ 一个 `<canvas>`（标题栏 + close、cascade 放置、click 聚焦）；rAF `putImageData`；DOM pointer/key 事件 → postMessage → worker → `server.postMotion/postButton/postKey`。
- tty 路线（`tty-layout.mjs` 的"只搬原始字节"）必须零退化：`check-tty-*` 全绿。

## 5. native golden 与 wl_demo 报文序列

- `web/x64-alpine/tests/fixtures/wl-demo-trace.json`：native c6wl↔wl_demo 抓的 byte-exact `client[]` / `server[]`（含每条报文的 SCM_RIGHTS fd 数）。W2 可用它做**附加**逐条比对（在 5-globals 口径下已知的三条 global 差异要显式豁免并注明）。
- wl_demo 固定 id：`1 display, 2 registry, 3 compositor, 4 shm, 5 seat, 6 xdg_wm, 7 surface, 8 xdg_surface, 9 toplevel, 10 pool, 11 buffer, 12 frame callback`；`send_msg(1, 0, NULL, 0)` 是**无 body 的 sync**，照 c6wl 的处理答。
- 抓取方式（复现）：`make check-linuxabi-g4`（Makefile ~L1689，`gcc -static -Os`）+ AF_UNIX 转发器记录两端字节。

## 6. 验收（每条贴原文数字）

```
node web/x64-alpine/tests/check-wayland-sys-node.mjs
node web/x64-alpine/tests/check-wayland-server-node.mjs
node tools/ci/run-node-suites.mjs --only check-wayland-sys-node
node tools/ci/run-node-suites.mjs --only check-wayland-server-node
node tools/ci/run-node-suites.mjs --only sockopt        # 零退化
node tools/ci/run-node-suites.mjs --only pipe2          # 零退化
```
