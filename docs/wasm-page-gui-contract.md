# W 线接口契约（normative，施工用）

> 配套设计：[wasm-page-gui-wayland.md](wasm-page-gui-wayland.md)。本文只规定**跨里程碑的接缝**：文件归属、合并顺序、adapter↔server 的 link 接口、wl_demo 的 oracle 报文序列。
> 与本文不一致的实现要在提交信息里写明偏差和理由。

## 1. 文件归属与合并顺序（避免互相踩踏）

| 里程碑 | 独占文件 | 禁止触碰 |
|---|---|---|
| W1 | `web/x64-alpine/web/adapter.mjs`、`web/x64-alpine/tests/check-wayland-sys-node.mjs`、`tools/ci/run-node-suites.mjs`（锚点 A） | page.js、worker.js、wayland-server.mjs、image/ |
| W2 | `web/x64-alpine/web/wayland-server.mjs`、`web/x64-alpine/tests/check-wayland-server-node.mjs`、`tools/ci/run-node-suites.mjs`（锚点 B） | adapter.mjs、page.js、worker.js |
| W3 | `web/x64-alpine/web/page.js`、`web/x64-alpine/web/worker.js`、`web/x64-alpine/tests/check-gui-page-node.mjs` | W1/W2 已落地的文件只做**接线**，不改语义 |
| W4 | lift + 分发（`image/build-uya-image.mjs` 或 module store）+ E2E | — |

- **W1 与 W2 并行**：两者都改 `run-node-suites.mjs`，但锚点不同 →
  - 锚点 A：紧跟 `id: 'sockopt'` 那一项之后插入 `{ id: 'wayland-sys', ... }`。
  - 锚点 B：`SUITES` 数组右括号 `];` 之前追加 `{ id: 'wayland-server', ... }`。
- **关键解耦**：`adapter.mjs` **不 import** `wayland-server.mjs`。服务端由 `options.waylandServer` 注入（见 §3.4）；没注入时 `connect()` 到 wayland path 返回 `-ECONNREFUSED`（诚实边界，不假造连接）。W3 才在 `worker.js` 里把真服务端接上。

## 2. wl_demo 的 oracle 报文序列（W1/W2/W3 三方共用）

客户端 = `tests/linux/wl_demo.c`（默认 1280×800，XRGB8888，红底 + 3 帧绿方块）。ID 分配固定：
`1=display 2=registry 3=compositor 4=shm 5=seat 6=xdg_wm_base 7=surface 8=xdg_surface 9=toplevel 10=pool 11=buffer 12=frame callback`。
wire：`word = (size<<16)|opcode`，头 8 字节 `<oid u32><word u32>`，小端；字符串 = `u32 len(含 NUL)` + bytes + 4 字节对齐。

| # | 方向 | 报文 | 备注（oracle 出处 = `user/c6wl/c6wl.c`） |
|---|---|---|---|
| 1 | C→S | `display(1).get_registry(new_id=2)` op1 `[2]` | dispatch L615 |
| 2 | S→C | `registry(2).global(name,iface,ver)` ×8 | 顺序 = compositor(1,v4)、shm(2,v1)、seat(3,v5)、output(4,v3)、xdg_wm_base(5,v2)、subcompositor(6,v1)、data_device_manager(7,v3)、xdg_activation_v1(8,v1)；L634–641 |
| 3 | C→S | `registry(2).bind` ×4 | compositor→3、shm→4、seat→5、xdg_wm_base→6（其余 global 客户端不 bind，计数即可） |
| 4 | C→S | `compositor(3).create_surface(7)` | |
| 5 | C→S | `xdg_wm_base(6).get_xdg_surface(8, surface=7)` | |
| 6 | C→S | `xdg_surface(8).get_toplevel(9)` | |
| 7 | C→S | `surface(7).commit` op6 无 body | 触发 configure |
| 8 | S→C | `toplevel(9).configure(w,h,states)` 然后 `xdg_surface(8).configure(serial)` | 顺序敏感，L348 `ev_configure`；states 走 `put_states`/空 array |
| 9 | C→S | `xdg_surface(8).ack_configure(serial)` op4 | |
| 10 | C→S | `shm(4).create_pool(id=10, size=w*h*4)` + **SCM_RIGHTS(memfd)** | body 只有 `[10, size]`，fd 是唯一附带 fd；`wl_shm_pool` 的 fd 位在 wire 上是新对象前的一个 u32——照 c6wl 的解法读附带 fd 序列 |
| 11 | C→S | `pool(10).create_buffer(11, off=0, w, h, stride=w*4, format=XRGB8888=1)` | |
| 12 | C→S ×3 帧 | `surface(7).attach(11,0,0)` → `damage(0,0,w,h)` → `frame(cb=12)` → `commit` | |
| 13 | S→C 每帧 | `callback(12).done(serial)` + delete callback；`buffer(11).release`（该 buffer 已无 surface 引用时） | L335 `ev_done`，L410 `released` 标志 |
| 14 | C→S | `display(1).sync`（wl_demo 发的是**无 body** 的 op0，照 c6wl 的处理答） | §3.6 |
| 15 | C→S | `close(fd)` → 服务端见 EOF | |

**未命中路径**（wl_demo 不用，但服务端要留语义位）：`get_keyboard`/`get_pointer` + `keymap` fd + `enter`/`frame`（seat v5 后 pointer 事件要跟 `wl_pointer.frame`，L245）。

**golden 建议（首选，不是必须）**：`make check-linuxabi-g4`（Makefile ~L1689 起，`gcc -static`）能本机跑通时，把 native c6wl↔wl_demo 的报文抓成 `web/x64-alpine/tests/fixtures/wl-demo-trace.json`，W2 用它做逐条比对；抓不到就退回按本表 + c6wl.c 行号硬编码，并在测试注释里标行号。

## 3. W1 侧：adapter 的数据面

### 3.1 pair 对象扩展（现状 `sockPairs` / `proc.pairFds`，adapter.mjs ~L2184、~L5428）

```
pair = { id, q: [q0, q1], refs: [n, n], pooled: Set<guestfd>,
         fdQ: [[], []],        // 新增：q 方向的 SCM_RIGHTS 附带 fd 队列
         link: null }          // 新增：end 1 = 服务端侧时挂 §4 的 link
q[e] = { list: [Uint8Array], len }   // q[0] = 客户端(guest)可读；q[1] = 服务端可读
```

- wayland 连接固定：**guest 端 = end 0，服务端端 = end 1**。服务端不是 guest fd，不进 `proc.pairFds`，只通过 `pair.link` 访问。
- `fdQ[e]` 的元素是 **fd record**（见 §3.3）。recv 侧字节与附带 fd 的配对规则：一个 `sendmsg`/`write` 报文段附带的一组 fd 作为一个批次入队；`recvmsg` 一次取走该方向队首的全部批次（v1 够用，写进注释）。
- 既有 read/write/close/dup/poll/fcntl 路径已经覆盖 pair（~L5458 `pairEndAt` 起）；**新增**：poll 的 POLLIN 要把"该方向 `fdQ` 非空"也算可读（只有 fd 没字节的情况必须能被 poll 看见）。

### 3.2 syscall 改动清单

| nr | 调用 | 改法 | 诚实边界 |
|---|---|---|---|
| 41 | `socket(AF_UNIX, SOCK_STREAM)` | adapter-owned fd（复用 host-fd 池 + `pairInstall`），**不走 kernelCall**；记 `rec.family/type` | 非 AF_UNIX 仍 kernelCall；`SOCK_DGRAM` AF_UNIX 不接 wayland |
| 42 | `connect` AF_UNIX + wayland path | path 匹配（默认 `$XDG_RUNTIME_DIR/wayland-0`，回退 `/run/user/0/wayland-0`、`/tmp/wayland-0`；可由 `options.waylandPaths` 追加）→ 建 pair + 注入服务端；返回 0 | 其他 path → `-ECONNREFUSED`；没注入服务端 → `-ECONNREFUSED`；`bind/listen/accept`(43/50/…) 仍内核拒绝 |
| 319 | `memfd_create(name, flags)` | adapter-owned fd `{pid, fd, name, size:0}`，**无 backing store** | `MFD_CLOEXEC/MFD_ALLOW_SEALING` 忽略（注释说明） |
| 76/285 | `ftruncate` on memfd | 设 `size` | 普通文件 fd 仍走原路径 |
| 9 | `mmap MAP_SHARED + memfd` | 现有 `directMmap` 窗口 + 注册 `proc.shmMaps: Map<fd,{va,len,off,pid}>` | 非 memfd 的 MAP_SHARED 保持现行为 |
| 11 | `munmap` | 注销 `shmMaps` 对应项 | |
| 46/45 | `sendmsg`/`recvmsg` SCM_RIGHTS | 解析 `SOL_SOCKET/SCM_RIGHTS` → `fdQ`；`recvmsg` 写回 control buffer（复用 `msgReadHeader` 的 control 指针） | 非 pair fd 仍 `-EOPNOTSUPP`；未知 cmsg level/type 保持拒绝 |
| 24 | `sched_yield` | no-op `0` | |

### 3.3 fd record（服务端读像素要用）

```
FdRec = { pid, fd, name, size }   // fd = 客户端侧的 guest fd 号（仅诊断用）
```
服务端**不**缓存映射：每次取像素经 `link.shmWindow(pid, fd)` → `{va,len,off}|null`，再 `link.readMem(pid, va+off, len)`。`memory.grow` 之后视图失效 → 每次 fresh 取，绝不保存 `Uint8Array`。

### 3.4 注入点

```js
const adapter = new WasmLinuxAdapter({ ..., waylandServer })   // waylandServer(link, opts) -> { onData, onClose, tick }
```
- `opts` 至少含 `{ width, height }`（默认 1280×800，可被 `options.waylandGeom` 覆盖）。
- 每次 guest 写入/sendmsg 之后，adapter 在**同一 syscall 内**同步调 `link` 消费方 `server.onData()`；`link.writeBytes` 满（`PAIR_CAP`）时留在队列，由下一次 `onData`/`tick` 续。
- 服务端主动断开 → `server.onClose()`；guest close 最后一个 fd → adapter 调 `server.onClose()`。
- adapter 暴露 `self.waylandStats = { conns, msgs, fdsPassed, frames, peakQueued }` 和 `self.waylandLinks`（供测试与 W3 枚举窗口）。
- `tick`（帧节奏/`wl_callback.done` 的延迟派发）挂到现有 `idleHook`（~L2367，`options.idle`；调用点 L3665/L4102）里跑，不要在 idle 里做重活。

## 4. W2 侧：`wayland-server.mjs` 的对外形状

纯 ESM，无 DOM、无 adapter import，node 里直接可测。

```js
export function createWaylandServer(link, opts) -> {
  onData(),            // link 有字节/fd 到达
  onClose(),           // 客户端断开
  tick(nowMs),         // frame callback 派发、buffer release
  state(): {...},      // 诊断：objects / globals / buffers / pending frames（测试断言用）
}
// opts = { width, height, present(frame), log? }
// frame = { surfaceId, toplevelId, serial, w, h, bytes(Uint8Array 视图，仅本次同步有效) }
```

- 服务端是**单客户端单连接**（一个 link = 一个 client）。多窗口 = 多 client = 多个 server 实例；跨客户端的语义（focus 切换、subsurface 树跨连接）v1 不做，写进注释。
- `present(frame)` 是 W3 的唯一像素出口：服务端在 `commit` 里读 `link.readMem` 得到视图，**同步**回调；消费方必须当场拷走（W3 拷进 SAB ring）。
- 语义一律镜像 `c6wl.c`（不是真 Wayland 规范）：configure 顺序、`ev_done` + obj delete、pointer.frame、`released` 标志、`keymap` 走 SCM_RIGHTS。差异要在文件头注释列出。
- 测试里用一个 **fake link**（内存队列 + fdQ + 假 shmWindow 指向一段 `Uint8Array`），按 §2 序列回放，断言：global 顺序/版本、configure 两条事件的顺序与 serial、ack 后无重复、每帧一个 `done` + 一次 `present`、`bytes` 首像素 = 红（0xff0000）中间方块 = 绿、buffer release 时机、EOF 后 `onClose` 幂等。

## 5. W3 侧：每 app 一个 canvas（page 是窗口管理器）

- `worker.js`：`import { createWaylandServer } from './wayland-server.mjs'`，作为 `waylandServer` 注入 adapter；`present(frame)` 把像素拷进 **per-toplevel 的双缓冲 SAB ring**（布局照 `tty-layout.mjs` 的风格另立 `gui-layout.mjs` 或在 worker 内定义，容量 1280×800×4×2），并把 `window-new/window-close/focus` 元数据 postMessage 给主线程。
- `page.js`：`xdg_toplevel` ↔ 一个 `<canvas>`（标题栏 + close 按钮、cascade 放置、click 聚焦）；rAF 里 `putImageData`；`pointermove/pointerdown/keydown` → postMessage `{type:'gui-input', toplevel, ...}` → worker → server。
- 现状 `page.js` 无 window/canvas 概念（tty 只有 SAB 原始字节搬运）；GUI 层要能与 tty 共存，不能破坏 `check-tty-*` 任何一条。
- 测试 `check-gui-page-node.mjs` 在 node 里用 DOM 桩（或抽出的纯函数模块）断言：toplevel 数 = canvas 数、cascade 坐标、焦点路由正确、SAB ring 里 3 帧像素序列非空且方块 x0 = 100/300/500。

## 6. 验收（每条都要贴数字）

```
node tools/ci/run-node-suites.mjs --only wayland-sys
node tools/ci/run-node-suites.mjs --only wayland-server
node tools/ci/run-node-suites.mjs --only gui-page
node tools/ci/run-node-suites.mjs                      # 全量，不得回归
```
（`--only` 用 SUITES 的 `id`，不是文件名；见 `tools/ci/run-node-suites.mjs`。）
