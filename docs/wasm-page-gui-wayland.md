# wasm 页面 GUI：Wayland-per-canvas 详细设计（W 线）

> 状态：**设计稿 R1（已自评审，待代码 owner 评审后开工）**。本文把"在 c6os wasm 页面上跑多个 GUI app"拆成可验收的 W1–W4 里程碑，并给出测试先行（TDD）的施工顺序。
> 关联：[linux-abi-gui-chrome.md](linux-abi-gui-chrome.md)、[todo.md](todo.md)、[user/c6wl/wire.h](../user/c6wl/wire.h)、[user/c6wl/c6wl.c](../user/c6wl/c6wl.c)、[tests/linux/wl_demo.c](../tests/linux/wl_demo.c)。

> 施工方式：独立分支 `feat/wasm-page-gui-wayland`（从 `main` 切出），每个里程碑一个提交；先提交失败测试（RED），再提交实现（GREEN），验收数字写进提交信息。未通过本文 §8 的验收矩阵前不合并 `main`。

---

## 0. 目标与口径

### 0.1 什么叫"GUI 跑起来"

"能跑"按四级定义，每级都有独立、可复现的验收；前一级不退才能进下一级：

| 级别 | 含义 | 验收 |
|---|---|---|
| **W0 客户端通路可用** | wl_demo 的 socket/connect/memfd/mmap/SCM_RIGHTS 全部在 adapter 落地 | `check-wayland-sys-node` PASS：wl_demo 的 syscall 序列在 adapter 里逐条答对 |
| **W1 服务端语义正确** | JS Wayland 服务端按 c6wl wire 方言答对 wl_demo 的协议流 | `check-wayland-server-node` PASS：服务端回放 wl_demo 消息序列，configure/frame done 事件正确 |
| **W2 屏上有画面** | 每个 xdg_toplevel 一个 `<canvas>`，像素从 app 线性内存读出并 blit | `check-gui-page-node` PASS：canvas 像素非空，3 帧渲染序列正确 |
| **W3 可日常演示** | 多个 app 多窗口多 canvas，输入（pointer/keyboard）生效 | 页面连续运行 wl_demo + 第二个 GUI app，输入流畅，不崩 |

**本设计只承诺 W0–W3；不承诺 GPU 加速、WebGL、音视频硬解、GTK/SDL/Chrome。**

### 0.2 目标客户端与平台

- **目标客户端**：`tests/linux/wl_demo.c`（自包含 C 程序，不链接 libwayland），用 `x64lang <elf> --backend=direct --soft-mmu --lift-all` 提升成 wasm。
- **目标架构**：x64lang direct wasm32 backend（`--backend=direct --soft-mmu`），无 x64_runtime.c，syscall 直接到 adapter dispatch。
- **目标机器**：浏览器页（web/x64-alpine），adapter 在 Worker 侧跑 guest，canvas 在主线程（page.js）。

### 0.3 不承诺的范围

- **GUI 工具包**（SDL/GTK/Qt）never lifted；第一批 GUI app 必须是小 C 程序（wl_demo 风格），direct lifter 接受。
- **不承诺** Chrome/Chromium 跑起来（那是 G 线的事，见 linux-abi-gui-chrome.md）。
- **不承诺** 跨进程共享内存（app 内存是 worker 侧 instance 导出 memory，服务端直接读，无需 SAB 共享）。

---

## 1. 架构总览

### 1.1 一个 app 一个 canvas，app 看到的是真正的 Wayland 人格

- **服务端在 adapter（JS）**，不在 guest 合成器：`web/x64-alpine/web/wayland-server.mjs` 实现 c6wl wire 方言（镜像 `user/c6wl/c6wl.c` 语义），挂在一个 socketpair endpoint 上。
- **每个 xdg_toplevel → 一个 `<canvas>`**：DOM 是窗口管理器（cascade 放置、焦点、close）。
- **客户端通路**：app `socket(AF_UNIX, SOCK_STREAM)` → `connect(/run/user/0/wayland-0)` → adapter 建 socketpair，一端给 guest fd，另一端归 JS 服务端。
- **像素**：app `memfd_create` + `mmap MAP_SHARED` → adapter 注册 `(pid, fd→va, len)` → 服务端从 app 的导出 linear memory 读像素（**无需跨进程共享内存**）。
- **输入**：canvas DOM 事件 → postMessage 到 Worker → wayland server → `wl_seat` pointer/keyboard → app。
- **帧节奏**：`wl_callback.frame` 由 rAF/idleHook tick 驱动；buffer release。

### 1.2 与既有路线的关系

- **fb0 路线（dumb monitor）**：两条路线可能共存，但 Wayland-per-canvas 路线先行。
- **第三个服务端实现**（JS vs c6wl native）要重走协议边缘案例（见 §3 服务端规格）。
- **page 变成窗口管理器**：偏离"只搬原始字节"的 tty-layout.mjs 路线；DOM 管理 per-window canvas 放置/焦点。

---

## 2. 客户端通路（syscall 层改动，adapter.mjs）

### 2.1 socket(41) AF_UNIX + SOCK_STREAM

- **现状**：`sysSocket`（adapter.mjs ~L6784）对 AF_UNIX 走 `kernelCall(41, 1, 1, 0)`，内核拒绝（无 AF_UNIX 对象模型）→ 返回错误。
- **改动**：AF_UNIX + SOCK_STREAM → adapter-owned fd（不走 kernelCall），记录 `rec.family = AF_UNIX, rec.type = SOCK_STREAM`。复用 socketpair 的 host-fd 池（`proc.pairFds`）。
- **诚实边界**：非 AF_UNIX family 仍走 kernelCall；SOCK_DGRAM 仍走 kernelCall（relay 或 control socket）。

### 2.2 connect(42) AF_UNIX + wayland path

- **现状**：`sysConnect`（~L6997）对任何 fd 走 `kernelCall(42, ...)`；AF_UNIX 无 kernel 行 → 失败。
- **改动**：AF_UNIX + `sun_path` 匹配 wayland path（默认 `$XDG_RUNTIME_DIR/wayland-0`，即 `/run/user/0/wayland-0`；可配置）→ 建 socketpair，一端给 guest fd，另一端挂 JS 服务端；记录 `rec.peerUnixPath = sun_path`。
- **诚实边界**：其他 AF_UNIX path → `-ECONNREFUSED`（无 bind/listen/accept，内核拒绝 43/50）。
- **复用**：`readSockaddr` 已解码 AF_UNIX `sun_path`（SUN_PATH_MAX=108）；`writeSockaddr` 已写回。

### 2.3 memfd_create(319)

- **现状**：dispatch 无 319 → `kernelCall(319)` → 内核拒绝 → `-ENOSYS`。
- **改动**：新增 `sysMemfdCreate`（adapter case 319）→ adapter-owned fd record `{name, size}`；`ftruncate(76/285)` 设 size。**无实际 backing store**：像素住在 mmap 出的 guest window 里。
- **诚实边界**：`MFD_CLOEXEC`/`MFD_ALLOW_SEALING` 标志忽略（v1 无 seal）。

### 2.4 mmap(9) MAP_SHARED + fd

- **现状**：`directMmap`（~L5350）对 direct module 是 bump allocator，忽略 flags/fd。
- **改动**：`flags & MAP_SHARED(0x01) && fd != -1` → `directMmap` + 注册 `proc.shmMaps: {fd, va, len, off}`；`munmap(11)` 注销。
- **像素注册**：`(pid, fd→va, len)` 让服务端从 app 导出 memory 读像素。

### 2.5 SCM_RIGHTS（sysSendmsg/sysRecvmsg）

- **现状**：`sysSendmsg`（~L7342）/`sysRecvmsg`（~L7377）对 cmsg 返回 `-EOPNOTSUPP`（`h.control !== 0n && h.controllen > 0n`）。
- **改动**：实现 SCM_RIGHTS（`SOL_SOCKET/SCM_RIGHTS`）：pair 对象扩展 `fdQ`（ancillary fd 队列）per endpoint；sendmsg 解析 cmsg fds → push `{fd, pid, va, len}` 到 pair 的 fdQ；recvmsg pop 写回 cmsg 到 guest 的 control buffer。
- **复用**：`msgReadHeader` 已解析 control pointer（L7310 附近）；`msgIovAt`/`msgIovTotal` 已走 iovec。

### 2.6 sched_yield(24)

- **现状**：dispatch 无 24 → `kernelCall(24)` → 可能 `-ENOSYS`。
- **改动**：no-op `0`（cosmetic；wl_demo 只在 connect 失败时命中，我们的 connect 立即成功）。

---

## 3. 服务端规格（wayland-server.mjs）

### 3.1 c6wl wire 方言

- **wire 格式**：`wl_word(size, opcode) = (size<<16)|opcode`（见 `user/c6wl/wire.h`）；消息头 8 字节（oid u32 + word u32），body 跟后。
- **全局 name**：`C6WL_NAME_COMPOSITOR 1, SHM 2, SEAT 3, OUTPUT 4, XDG_WM 5, SUBCOMP 6, DATA_MGR 7, ACTIVATION 8`（c6wl 固定分配；客户端 bind 时按 interface 匹配）。
- **对象类型**：`C6WL_T_DISPLAY=1..C6WL_T_DUMMY`（registry, compositor, shm, shm_pool, buffer, seat, pointer, keyboard, output, xdg_wm, xdg_surface, xdg_toplevel, surface, callback, subcompositor, data_mgr, activation, act_token）。

### 3.2 ID 分配

- **bind 确定性顺序分配**（从 3 起）：compositor=3, shm=4, seat=5, xdg_wm=6（按 global 到达顺序）；wl_demo 后续用 3=compositor, 7=surface, 8=xdg_surface, 9=toplevel。
- **client-chosen IDs for new objects**：create_surface/get_xdg_surface/get_toplevel/create_pool/create_buffer 由客户端传新 id。

### 3.3 事件序列

- **configure**：`xdg_surface.configure` + `xdg_toplevel.configure`（toplevel 先，无 serial；surface 后，带 serial）——见 `user/c6wl/c6wl.c` ~L348 `ev_configure`。
- **wl_callback.done**：`ev_done(callback)` → `send_msg(callback, 0, ...)` + `obj_del(callback)`（~L335）。
- **wl_callback.frame**：seat v5+ 后跟 `wl_pointer.frame`（否则 Chromium 的 WaylandPointer 会把事件攒着等 frame）——见 ~L245 `ptr_frame`。

### 3.4 buffer 生命周期

- **attach/damage/frame/commit** → 服务端合成 → buffer release：`b->released` 标志（~L410）；`wl_buffer.destroy`（opcode 0，~L862）。
- **fd 接收**：服务端 `recvmsg` 收 SCM_RIGHTS fd（`c6wl.c` ~L1316 `cmsgbuf`）；记录 `{fd, pid, va, len}` 用于像素读。

### 3.5 输入

- **per-client wl_pointer/wl_keyboard**：`g_pointer_cli/g_keyboard_cli`（各自属于哪个客户端）；`enter` 事件按客户端发（~L815/L823）。
- **pointer/keyboard 事件**：motion/button/key 按 focused toplevel 发；seat v5+ 后跟 pointer.frame。
- **keymap fd**：`wl_keyboard.keymap(format, fd, size)`，fd 走 SCM_RIGHTS（~L993）。

### 3.6 wl_display.sync

- `send_msg(1, 0, NULL, 0)` → 服务端答 `wl_display.sync` done 事件。

---

## 4. 像素通路

### 4.1 pid→instance memory read

- **服务端从 app 导出 memory 读像素**：`(pid, va, len)` 注册 → 服务端读 `proc.instance.exports.memory` 的 `(va, len)` 区域。**无需跨进程共享内存**（app 内存是 worker 侧 instance 导出 memory）。
- **memory.grow 失效**：每次读用 fresh `guestBytes()`（adapter 已这么做）；不缓存 buffer 引用。

### 4.2 worker→main：SAB frame ring

- **双缓冲 SAB ring** per toplevel：worker 写像素进 SAB（`Uint8ClampedArray` backed by `SharedArrayBuffer`），main 线程 rAF blit（`ctx.putImageData(new ImageData(new Uint8ClampedArray(sab), w, h))`）。
- **1280x800x4 = 4 MB/frame**，60fps = 240 MB/s 拷贝——重但 OK for demo（wl_demo 只 3 帧 then exit）。
- **v1 = SAB + putImageData**（简单、可 node 测试）；later 优化到 OffscreenCanvas（避免一次拷贝）。

### 4.3 canvas 像素读

- **main 线程不能直接读 worker memory**（worker memory 私有）；SAB 是桥（已用于 tty ring，见 `web/x64-alpine/web/tty-layout.mjs`）。
- **OffscreenCanvas**：worker 画到 OffscreenCanvas，transfer control 到 main 线程。但 page 现在不用 OffscreenCanvas；per-canvas DOM 管理仍在 main 线程。

---

## 5. 输入通路

### 5.1 canvas DOM 事件 → worker → server

- **main 线程 canvas 事件**（pointer move/button/keyboard）→ `postMessage` 到 Worker → adapter/wayland server 注入 `wl_seat` → app 读 via socket。
- **Worker 收消息**：via 现有 SAB bridge（`pumpHostControl` / tty idle hook）；新增 control message type "gui-input"。

### 5.2 焦点/拖拽：DOM 窗口管理

- **cascade 放置**：新 toplevel 按 cascade 偏移放置（避免重叠）。
- **点击聚焦**：click on canvas → focused toplevel → wl_seat pointer/keyboard 发给该 client。
- **close 按钮**：DOM 标题栏 close 按钮 → `xdg_toplevel.close` 事件 → app 退出。

---

## 6. 窗口管理（DOM）

### 6.1 per-xdg_toplevel 一个 `<canvas>`

- **每个 xdg_toplevel → 一个 `<canvas>`**：DOM 是窗口管理器。
- **放置/焦点/close**：DOM 管理（cascade、click focus、close button）。
- **多窗口多 canvas**：多个 app → 多个 canvas → 多个 toplevel。

### 6.2 偏离"只搬原始字节"

- **tty-layout.mjs**："the page only ever moves raw bytes"（SAB ring 布局，CTRL_BYTES=64, IN/OUT rings, COLS/ROWS）——确认 page 现在无 window/canvas 概念。
- **GUI 路线**：page 变成窗口管理器（diverges from "dumb monitor" fb0 route）；DOM 管理 per-window canvas。

---

## 7. 程序分发

### 7.1 wl-demo lift

- **lift cmd**：`x64lang <elf> --backend=direct --soft-mmu --lift-all --argv <name> -o out.wasm --stats`（见 `web/x64-alpine/image/build-uya-image.mjs` ~L155 PROGRAMS[]）。
- **GZIP_LEVEL=6**；BUSYBOX=`/bin/busybox` kind "image"；refuses on ELF sha mismatch（`BUSYBOX_ELF_SHA256`, `LIBC_SHA256` consts）。

### 7.2 分发机制（三选一）

- **PROGRAMS[]**（canonical，image rebuild）：`{ path:'/usr/bin/wl-demo', argv:['wl-demo'], libs:'auto' }` + iconv/getconf/scanelf/apk；"adding an entry is the entire change for the next program"。重（需 rebuild image.bin）。
- **module store**（fast iteration）：installed modules from `/2` firmware（worker.js ~L1276），`.c6wasm` 模块运行时安装；`_installedProgramFor` 解析。快（不 rebuild）。
- **image-extra**（read-only node）：`web/x64-alpine/web/image-extra.mjs` 机制，synthetic read-only VFS nodes layered over Alpine image（如 `/usr/bin/curl` verbatim copy）；不 rebuild image.bin。但 wl-demo 是 lifted wasm，需 kind:"program" 行。

**W4 决定**：先 module store（fast），后 PROGRAMS[]（canonical）。

### 7.3 第二个 GUI app

- **多窗口演示**：第二个小 C 程序（wl_demo 风格）lift + 分发；两个 app → 两个 canvas → 两个 toplevel。

---

## 8. 测试策略

### 8.1 测试 harness 约定

- **`check-*-node.mjs`** 命名（如 `check-bind-node.mjs`, `check-direct-window-node.mjs`, `check-full-page.mjs`）；runner `tools/ci/run-node-suites.mjs --only <suite>`。
- **新 suite**：`check-wayland-sys-node.mjs`（W1）、`check-wayland-server-node.mjs`（W2）、`check-gui-page-node.mjs`（W3）；注册进 `tools/ci/run-node-suites.mjs` SUITES[]（`{ id, file }`）。

### 8.2 native G4 作为 oracle

- **`user/c6wl/c6wl.c`**（native compositor，G4 PASS）+ `tests/linux/wl_demo.c`（native client）作为语义 oracle；JS 服务端镜像 c6wl.c 语义，wl_demo 在 JS 服务端上 PASS 与在 native c6wl 上 PASS 一致。
- **Makefile G4 规则**（~L1689–1698）：`G4_SRC := user/c6wl/c6wl.c`, `WL_DEMO_SRC := tests/linux/wl_demo.c`, static -Os builds；~L2813 c6wl 安装到 `$(CHROME_ROOT)/usr/bin/c6wl`。

### 8.3 验收矩阵

| 里程碑 | 验收命令 | 结果 |
|---|---|---|
| W1 | `node tools/ci/run-node-suites.mjs --only check-wayland-sys-node` | PASS：wl_demo syscall 序列逐条答对 |
| W2 | `node tools/ci/run-node-suites.mjs --only check-wayland-server-node` | PASS：服务端回放 wl_demo 消息序列，configure/frame done 正确 |
| W3 | `node tools/ci/run-node-suites.mjs --only check-gui-page-node` | PASS：canvas 像素非空，3 帧渲染序列正确 |
| W4 | E2E：page 启动 wl-demo，窗口出现，3 帧渲染 | 窗口出现 + 3 帧渲染 + 输入生效 |

---

## 9. 里程碑 W1–W4 + 施工顺序（TDD）

### 9.1 W1：adapter syscall 层

- **范围**：`web/x64-alpine/web/adapter.mjs`（socket/connect/memfd/ftruncate/mmap/SCM_RIGHTS/sched_yield）+ 新测试 `web/x64-alpine/tests/check-wayland-sys-node.mjs`。
- **边界**：不碰 page.js/worker.js/image；只改 adapter.mjs + 新测试。
- **验证**：`node tools/ci/run-node-suites.mjs --only check-wayland-sys-node`（需注册进 SUITES[]）。

### 9.2 W2：JS Wayland 服务端

- **范围**：新文件 `web/x64-alpine/web/wayland-server.mjs`（c6wl wire 方言，镜像 c6wl.c 语义）+ 新测试 `web/x64-alpine/tests/check-wayland-server-node.mjs`。
- **边界**：不碰 adapter.mjs（W1 的 turf）；只写 wayland-server.mjs + 测试。
- **接口契约**：server attach 到 socketpair endpoint；读 bytes + fds from pair 的 ancillary queue；写响应回。定义 attach API：`attach(endpoint, procId)` 等——worker 应设计接口匹配 adapter.mjs 的 pair 机制（`pairEndAt`, `pair.q` 等）。
- **验证**：`node tools/ci/run-node-suites.mjs --only check-wayland-server-node`。

### 9.3 W3：page 集成

- **范围**：`web/x64-alpine/web/page.js` + `web/x64-alpine/web/worker.js`（canvas per xdg_toplevel, SAB pixel ring, rAF blit, focus/drag, input event → server）+ 新测试 `web/x64-alpine/tests/check-gui-page-node.mjs`。
- **边界**：依赖 W1 + W2；只改 page.js/worker.js + 新测试。
- **验证**：`node tools/ci/run-node-suites.mjs --only check-gui-page-node`。

### 9.4 W4：wl-demo 分发 + E2E

- **范围**：lift wl-demo.c（x64lang direct backend）+ 分发（module store 或 PROGRAMS[]）+ E2E 测试：page 启动 wl-demo，窗口出现，3 帧渲染。
- **边界**：依赖 W3；只改分发机制 + E2E 测试。
- **验证**：E2E：窗口出现 + 3 帧渲染 + 输入生效。

### 9.5 施工顺序（TDD）

- **独立分支** `feat/wasm-page-gui-wayland`（从 `main` 切出），每个里程碑一个提交。
- **先提交失败测试（RED）**，再提交实现（GREEN），验收数字写进提交信息。
- **未通过 §8 验收矩阵前不合并 `main`**。

---

## 10. 风险与不承诺

### 10.1 不承诺的范围

- **GUI 工具包**（SDL/GTK/Qt）never lifted；第一批 GUI app 必须是小 C 程序（wl_demo 风格），direct lifter 接受。
- **不承诺** Chrome/Chromium 跑起来（G 线的事）。
- **不承诺** GPU 加速、WebGL、音视频硬解。

### 10.2 第三个服务端实现

- **JS vs c6wl native**：第三个服务端实现要重走协议边缘案例（configure 序列、frame done、buffer release、SCM_RIGHTS fd 传递、keymap fd）。
- **诚实边界**：服务端语义镜像 c6wl.c，不发明可达性；bind/listen/accept 仍 -ENOSYS（内核拒绝）。

### 10.3 page 变成窗口管理器

- **偏离"只搬原始字节"**：tty-layout.mjs 的"the page only ever moves raw bytes"路线；GUI 路线让 page 变成窗口管理器（DOM 管理 per-window canvas 放置/焦点）。
- **两条路线可能共存**：fb0 路线（dumb monitor）与 Wayland-per-canvas 路线共存，但后者先行。

### 10.4 像素拷贝重

- **1280x800x4 = 4 MB/frame**，60fps = 240 MB/s 拷贝——重但 OK for demo；later 优化到 OffscreenCanvas。
- **memory.grow 失效**：每次读用 fresh `guestBytes()`；不缓存 buffer 引用。

---

## 附录 A：关键文件索引

- `web/x64-alpine/web/adapter.mjs`：syscall dispatch（~L9800–9840）、sysSocket（~L6784）、sysConnect（~L6997）、sysSendmsg/sysRecvmsg（~L7342/7377）、directMmap（~L5350）、socketpair（~L5428）、idleHook（~L2367, options.idle）。
- `user/c6wl/wire.h`：wire 常量（wl_word, C6WL_NAME_*, C6WL_T_*, WL_SHM_FORMAT_*）。
- `user/c6wl/c6wl.c`：native compositor 语义 oracle（dispatch ~L615, ev_configure ~L348, ev_done ~L335, ptr_frame ~L245, buffer ~L862, keymap fd ~L993）。
- `tests/linux/wl_demo.c`：目标客户端（socket ~L191, connect ~L199, memfd ~L272, ftruncate ~L274, mmap ~L275, sendmsg SCM_RIGHTS ~L95, pump ~L125）。
- `web/x64-alpine/image/build-uya-image.mjs`：PROGRAMS[]（~L155）、lift cmd、GZIP_LEVEL=6、BUSYBOX sha consts。
- `web/x64-alpine/web/image-extra.mjs`：synthetic read-only VFS nodes（不 rebuild）。
- `web/x64-alpine/web/tty-layout.mjs`：SAB ring 布局（CTRL_BYTES=64, IN/OUT rings）。
- `web/x64-alpine/index.html` + `web/page.js`：xterm page（canvas 元素会加在这里）。
- `web/x64-alpine/tests/`：`check-*-node.mjs` 约定；runner `tools/ci/run-node-suites.mjs`。
- `Makefile`：G4 规则（~L1689–1698）、c6wl 安装（~L2813）、check-pages（~L5080/5138）。
- `docs/linux-abi-gui-chrome.md`、`docs/linux-abi-g5-wayland-gaps.md`：G0–G8 设计 + Chrome 协议 gap 列表（P0–P2 修复）供 JS 服务端语义清单。

---

## 附录 B：评审记录

（待代码 owner 评审后填充。）