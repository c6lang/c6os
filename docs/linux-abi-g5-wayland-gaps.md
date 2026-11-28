# G5：Chrome 131 on Wayland 的协议差距与验收基础设施

> 范围：只读分析 `user/c6wl/c6wl.c`、`user/c6wl/wire.h`，以及 Chromium
> 131.0.6778.108 的 `ui/ozone/platform/wayland` 源码；不改 `linux/`、
> `port/`、`user/c6wl/`、`tests/t_iso_alpine.c6`、内核或既有 C 代码。
> 本文的 `c6wl.c:NNN` 均指当前工作树中的行号（2026-11-27 版本）。
>
> 结论先行：**c6wl 已经具备 Chromium 131 硬性启动所需的全部 global**
> （`wl_compositor`、`wl_shm`、`xdg_wm_base`、`wl_output`、`wl_seat`）。
> Chrome 连上后不建 `xdg_surface` / 不 commit，不是“缺一个必绑 global”，
> 而是下面 P0 的事件语义与对象生命周期问题；guest 侧目前还叠加了
> Chrome 真实浏览器模式早段 SIGSEGV（另一代理负责，本文不归因、不调试）。
>
> **2026-11-28 更新（修复状态）**：§2 的 P0-1…P0-5 已在 `user/c6wl/c6wl.c`
> 落地（`wl_output.mode` flags、toplevel→surface 的 configure 顺序、首次
> commit 后才发初始 configure、每帧 `wl_buffer.release`、callback
> `done`+`delete_id` 回收）。验证：`make check-linuxabi-g4` PASS；同一 ISO
> 用 QEMU `screendump` 手验第三帧绿块/红底像素 PASS；另跑 600 帧 wire 级
> 自测（每帧 release/done/delete_id、对象槽不耗尽）。guest 侧的
> `make check-linuxabi-g4-guest` 也已 PASS（见下一段）。
>
> **2026-11-28 第二轮（guest 侧内核修复）**
>
> 1. **`iretq` #GP 回归已定位并修复（根因不在 c6wl）**：
>    `port/x86_64/linux.c::port_linux_arch_init` 把 STAR 的内核 CS 写在了
>    `wrmsr(0xC0000081, lo, hi)` 的 **lo** 里（`0x00080000` 是 bits 19），
>    于是 `STAR[47:32]=0` —— 每次 `syscall` 之后内核实际跑在 **CS=0**。
>    64 位段基址为 0，所以平时完全看不出来；但一旦在 syscall 上下文里再
>    出错（例如信号投递写用户栈触发 COW #PF），异常帧里 `cs=0`、`rflags=2`，
>    修好后 `iretq` 回 CS=0 就 `#GP(0)`，再连锁成“CPU 异常 vec=13”。
>    修法：`hi` 改成 `0x00180008`（bits 47:32=0x08、bits 63:48=0x18）。
>    验证：`[kpf] fixed ... cs=0000000000000008` 且 `g4-done` 打印，
>    `make check-linuxabi-g4-guest` → `PASS: linuxabi-g4 guest`。
> 2. **AF_UNIX `SO_PASSCRED` / `SCM_CREDENTIALS` 已补**：`linux/afunix.c`
>    记录每条消息的发送方 pid，`setsockopt(SO_PASSCRED)` 打开后 recvmsg
>    额外回一条 `SCM_CREDENTIALS`（`cmsg_len=16+12`，pid/uid=0/gid=0），
>    并且必须**在消费消息之前**取 pid（否则拿到的是下一条）。修完 Chromium
>    crashpad 的 `socket.cc: missing credentials` 与
>    `exception_handler_server.cc: invalid credentials` 全部消失。
> 3. **文件映射探针 `tests/c6mmtest.c`（新增）**：逐页比对
>    `mmap(MAP_PRIVATE)` 与 `pread()` 的内容，验证内核文件页映射/页缓存
>    一致性（怀疑过“文本段串页”）。结果：3361 页含崩溃点那一页全部一致
>    （`keybyte[0x8662a90] file=d7 map=d7`），**排除**了映射错页。
> 4. **仍然阻塞 G5 的**：Chrome 131 的 renderer/zygote 子进程启动后立刻在
>    chromium 文本段 `0x8663a91` 执行 `int3`（SIGTRAP；同帧栈上有 canary
>    `d6cfc8c1bab300a5` 和 `0xaaaaaa000000000b` 毒值，形态像
>    `__stack_chk_fail`/`CHECK`），随后 browser 进程也 `int3` 退出。
>    下一步排查方向（按成本排序）：① dump 该进程的 `/proc/<pid>/maps` 与
>    Chrome 的 `--enable-logging=stderr --v=1` 末尾日志，确认是哪条 CHECK；
>    ② 审 `mmap`/`mremap`/`munmap`/`mprotect(PROT_NONE)`/`madvise` 对
>    PartitionAlloc 保护页的语义；③ 补最小 `ptrace(PTRACE_ATTACH/
>    GETREGS/PTRACE_CONT/DETACH)`，让 crashpad 能在 guest 里取堆栈。
>
> **2026-11-28 第三轮（把范围收窄到“哪条路径”）**
>
> 本轮做了什么/排除了什么：
> - `--enable-logging=stderr --v=1`：崩溃前最后一条日志是
>   `VERBOSE1:zygote_main_linux.cc(201) ZygoteMain: initializing 0 fork
>   delegates`，**紧跟着**就是 `vec=3` —— 说明崩在 zygote 初始化之后、
>   处理第一个请求（fork 出 renderer）之前的那段。`--single-process`
>   （browser 自己崩，rip=0x65d7bf6）和 `--js-flags=--jitless`（同样崩）都
>   改变不了结论：不是 zygote 特有、也不是 V8 JIT 代码空间。
> - `[lx] exc` 打印加了 `cs=`/`rfl=` 和 **code-ptr 扫描**（用户 RSP 往上
>   2KB 里落在 chromium 文本段的值，相当于廉价栈回溯）。崩溃现场固定为：
>   `vec=3 err=0 rip=0x8663a91`（zygote，两个子进程同一地址）/
>   `rip=0x65d7bf6`（browser），**栈上有 canary `d6cfc8c1bab300a5` 和
>   `0xaaaaaa000000000b`（0xAA 毒值 + 长度 11）**，形如
>   `__stack_chk_fail`/`ImmediateCrash`。
> - **已排除**：文件页映射错页（`c6mmtest` 3361 页逐页 OK）、ELF 段权限
>   没生效（`linux/elf64.c` 按 `p_flags` 设 R/W/X，且 CR0.WP=1）、IDT
>   向量表错位（`x86_exc_table[0..31]` 与 `.irp` 桩一一对应）、STAR 导致的
>   syscall 期 CS=0（已修，g4 由 RED 转 PASS）、SCM_CREDENTIALS（已补）。
> - **崩点就是 `IMMEDIATE_CRASH` sled（结论修正）**：进程内地址 = 0x400000 +
>   ELF 虚拟地址，ELF 虚拟地址 = 文件偏移 + 0x1000。按这个换算，
>   zygote 的 0x8663a91 → 文件偏移 **0x8262a91**，那里正是 `cc 0f 0b`
>   （`int3; ud2`）；browser 的 0x65d7bf6 → 0x61d6bf6，同样落在
>   `cc 0f 0b` 上；`--headless=old` 的新崩点 0x4481c41、0x68a0fbe 也一样。
>   **所以四个崩点全是 Chrome 自己的 `IMMEDIATE_CRASH()`（CHECK 失败）**，
>   不是代码页被改写、也不是异常向量错——之前"0x8663a90 不是 0xcc"的
>   结论是偏移算错了 0x400000（把进程地址直接当 ELF 虚拟地址比）。
>   剩下唯一要回答的问题就是**哪条 CHECK 失败**，最省事的手段仍是
>   **补最小 ptrace**，让 crashpad 在 guest 里把真实调用栈打出来。

---

## 1. 证据与方法

### 1.1 Chromium 131 源码（固定 tag）

从 `chromium.googlesource.com` 取
`refs/tags/131.0.6778.108/ui/ozone/platform/wayland/`，关键文件：

| 文件 | 用途 |
|---|---|
| `wayland_connection.cc` | global 注册/绑定、`WlGlobalsReady()`、`wl_registry` 监听 |
| `wayland_output.cc` | `wl_output.geometry/mode/done` 处理，`is_ready_` |
| `wayland_output_manager.cc` | 输出 scale/primary 选取 |
| `wayland_seat.cc` | `wl_seat` 版本 1..8，capabilities → get_pointer/get_keyboard |
| `wayland_keyboard.cc` | keymap、key、modifiers（本文只核对未发送的事件） |
| `xdg_surface_wrapper_impl.cc` | `xdg_surface.configure` 回调 |
| `xdg_toplevel_wrapper_impl.cc` | `xdg_toplevel.configure` 回调 |
| `wayland_toplevel_window.cc` | 首帧创建顺序、configure 状态应用 |
| `wayland_toplevel_window.cc` 的 `CreateShellToplevel` | attach/commit/get_xdg_surface 顺序 |
| `wayland_window.cc` 的 `ProcessPendingConfigureState` | pending toplevel state 的应用时机 |

### 1.2 宿主 Chromium 139 实测（仅作旁证，不是 guest 131 结论）

`/usr/bin/chromium` 是 **Chromium 139.0.7258.66**。用未修改的
`build/x86/c6wl.elf` 运行：

```sh
D=$(mktemp -d)
build/x86/c6wl.elf --socket=$D/wayland-0 --output=$D/out.ppm \
  --width=800 --height=600 >$D/c6wl.log 2>&1 &
XDG_RUNTIME_DIR=$D WAYLAND_DEBUG=1 timeout 15 chromium \
  --ozone-platform=wayland --no-sandbox --disable-gpu \
  --user-data-dir=$D/profile --window-size=800,600 about:blank
```

结果：Chrome 连上、绑定 7 个 global、创建 **一个光标 surface**
（`wl_compositor#4.create_surface(new id wl_surface#15)`），随后 15 s 内
**没有** `xdg_wm_base.get_xdg_surface`、没有 `xdg_toplevel`、没有
`wl_surface.attach/commit`，c6wl 输出 `0 frames`，Chrome 被 `timeout`
杀掉（rc=124）。这不是缺 global：Chrome 的 `WaylandConnection::Initialize()`
（`wayland_connection.cc:254-289`）在两次 `RoundTripQueue()` 后已经通过
`WlGlobalsReady()`/`WlObjectsReady()`，并完成 `buffer_factory` 初始化；
它停在窗口建立之前。宿主 139 与 guest 131 行为不同，不能把 139 的停点
直接当成 guest 131 的崩溃原因。

### 1.3 静态核对结果

- Chromium 131 `WlGlobalsReady()`（`wayland_connection.cc:354-363`）只要求：
  1. `compositor_` 非空；
  2. `output_manager_` 存在且 `IsOutputReady()` 为真（收到 `wl_output.done`）。
- `wl_shm`、`xdg_wm_base`、`wl_seat` 是在这之后单独检查/使用的：
  `:271-285` 分别检查 `buffer_factory()->shm()`、`shell_`，seat 仅告警。
- 因此最小可启动集合是：`wl_compositor` + `wl_output`（含 `done`）+
  `wl_shm` + `xdg_wm_base` + **可用的 `wl_seat`**（否则
  `UpdateInputDevices()` 的 `CreateMouseDevices()` 会解引用空 seat）。
  c6wl 全部提供，且版本满足：

| global | Chromium 131 绑定 | c6wl 通告 | 结论 |
|---|---|---|---|
| `wl_compositor` | `min(version, 4)` | 4 | OK |
| `wl_shm` | 必须正好 1 | 1 | OK |
| `wl_output` | 2..4 | 3 | OK |
| `wl_seat` | 1..8 | 5 | OK（但见 P1：v5 应发 `wl_pointer.frame`） |
| `xdg_wm_base` | `min(version, 5)` | 2 | 基本窗口 OK；v4/v5 特性降级 |
| `wl_subcompositor` | 1 | 1 | OK（仅 dummy） |
| `wl_data_device_manager` | 3 | 3 | OK（仅 dummy，剪贴板缺失） |

> 关键点：**c6wl 的 7 个 global 全部在 Chromium 131 的“必需/识别”列表内，
> 没有硬性缺失项。** 下一步不是继续加 global，而是修 P0 事件。

---

## 2. P0：会直接卡住“建 surface / 首帧 / 持续 commit”的问题

### P0-1 `wl_output.mode` 的 `flags` 错发 0，Chrome 拿不到当前模式

- 代码：`user/c6wl/c6wl.c:290`
  ```c
  put_u32(b, &o, 0);   /* flags current */
  ```
- Chromium 131：`wayland_output.cc:241-251` 的 `OnMode()` 只有
  `flags & WL_OUTPUT_MODE_CURRENT` 时才设置 `physical_size_`：
  ```cpp
  if (self && (flags & WL_OUTPUT_MODE_CURRENT))
    self->physical_size_ = gfx::Size(width, height);
  ```
  `wl_output.mode` 事件第 1 个参数就是 `flags`；`WL_OUTPUT_MODE_CURRENT` 值
  是 `1`。
- 最小修复：`c6wl.c:290` 改为：
  ```c
  put_u32(b, &o, 1u);   /* WL_OUTPUT_MODE_CURRENT */
  ```
- 影响：不改时 `WaylandOutput` 的 `physical_size` 为 0×0，
  `WaylandScreen` 的主输出矩形/`GetOutputIdMatching(GetBoundsInDIP())`
  都可能落到错误分支；这是“Chrome 已通过初始化但窗口不 map/不 commit”
  的第一嫌疑。**必须改。**

### P0-2 `xdg_surface.configure` 与 `xdg_toplevel.configure` 的发送顺序反了

- 代码：`c6wl.c:251-265` 的 `ev_configure()`：
  - `:257` 先发 `xdg_surface.configure(serial)`；
  - `:258-264` 后发 `xdg_toplevel.configure(width,height,states)`。
- xdg-shell 规定：**`xdg_surface.configure` 是配置序列的最后一个事件**，
  客户端收到它后才会把此前累积的 toplevel pending state 一起 ack/apply。
- Chromium 131：
  - `xdg_surface_wrapper_impl.cc:84-97` 的 `OnConfigure()` 直接调用
    `WaylandWindow::HandleSurfaceConfigure(serial)`；
  - `wayland_toplevel_window.cc:717-719` → `ProcessPendingConfigureState()`；
  - `wayland_window.cc:1335-1387` 用 `GetLatestRequestedState()` 补默认值，
    然后 `RequestStateFromServer(state, serial)`。
  如果 surface configure 先到，Chrome 会在 toplevel configure **还没写入
  `pending_configure_state_`** 时先应用一次状态；后续 toplevel configure
  只更新 pending，却没有新的 surface configure 来触发第二次 apply。
- 最小修复：在 `ev_configure()` 内把两段对调，且只在 toplevel 存在时
  先发 toplevel，最后用同一个 `serial` 发 surface：
  ```
  先 tl: xdg_toplevel.configure(width,height,empty states)
  后 xs: xdg_surface.configure(serial)
  ```
  对应 `c6wl.c:257` 与 `:258-264` 调整顺序；`serial` 仍用 `++g_serial`。
- 影响：窗口尺寸/激活状态可能一直停在“最新请求值”，首帧配置不生效；
  也可能让 Chrome 的 configure 状态机把后续帧节流掉。**必须改。**

### P0-3 初始 configure 发得太早：在 `get_toplevel` 里就发，而不是等首次 commit

- 代码：`c6wl.c:526-533` 的 `xdg_surface.get_toplevel` 分支在创建
  toplevel 后立即 `ev_configure(o, tl)`。
- Chromium 131 的首帧顺序（`wayland_toplevel_window.cc` 的
  `CreateShellToplevel()`）是：
  1. 创建 `wl_surface`；
  2. `wl_surface_attach(surface, nullptr, 0, 0)` 并
     `root_surface()->Commit(false)`（无 buffer 的初始 commit）；
  3. `xdg_wm_base.get_xdg_surface`；
  4. `xdg_surface.get_toplevel`；
  5. 设置 app_id/title 等；
  6. `root_surface()->Commit(true)`。
- 当前 c6wl 在步骤 4 就发 configure；此时 Chrome 的
  `XDGSurfaceWrapperImpl` 监听器刚装上，能收，但第 6 步 commit 时
  `o->configured` 还是 0，`c6wl.c:555-561` 会**再发一次** configure。
  两次 configure + 无 buffer 的 configure 序列，会让 Chrome 的
  ack/pending 状态多一轮，首帧 attach 之后的 frame callback 容易丢失。
- 最小修复：
  - 删除 `c6wl.c:529-533` 中 `get_toplevel` 里的 `ev_configure()` 调用
    （只保留 `obj_new`）；
  - 保留 `:555-561` 的首次 commit 触发；
  - 若想严格符合“首帧 configure 在 initial commit 之后”，可让
    `wl_surface.commit` 在 `o->has_buffer == 0` 且 `xs && !configured`
    时发（当前逻辑已经接近，只是提前发了一次）。
- 影响：首帧配置时序错乱；与 P0-2 叠加时，Chrome 可能永远不进入
  “有 buffer 的 commit → `composite()`”路径，表现为不建窗口内容。

### P0-4 `wl_buffer.release` 从不发送，Chrome 的 buffer 池首帧后枯竭

- 代码：`c6wl.c:358-396` 的 `composite()`：mmap、拷像素、`fb_present()`、
  `g_frames++`，**没有** `wl_buffer.release`。
- Wayland 规定：compositor 用完客户端 `wl_buffer` 后必须发
  `wl_buffer.release`（`wl_buffer` 事件 0，无参数），客户端才能复用。
- Chromium 131 的 `WaylandBufferManagerHost` 把“已 attach 未 release”
  的 buffer 标为 in-use；软件路径下 buffer 池很小，首帧后 Chrome 拿不到
  可复用 buffer，就停止产生下一帧（而 G5 要求键盘输入改变 DOM 后重绘）。
- 最小修复：在 `composite()` 完成 `fb_present()`/帧计数后，对当前
  buffer id 发送：
  ```c
  send_msg(buf->id, 0, NULL, 0);   /* wl_buffer.release */
  ```
  位置在 `c6wl.c:391` 之后、`g_frames++` 前后均可；若 `attach` 了新
  buffer，还应 release 旧 buffer。**必须改。**

### P0-5 `wl_callback` 不释放、不发 `wl_display.delete_id`，512 个帧回调后对象表耗尽

- 代码：
  - `g_obj[512]` / `g_nobj`：`c6wl.c:51-52`；
  - `obj_new()` 到上限直接返回 NULL：`:82-85`；
  - `wl_surface.frame`（请求 3）创建 callback 对象：`:549-554`；
  - `commit` 里对 pending callback 逐个 `ev_done()`：`:581-587`；
  - `ev_done()` 只发 done，**不删除 server 端对象**：`:243-249`；
  - `wl_display.sync` 的 callback 同样只 done、不删：`:447-451`。
- 后果：Chrome 每帧都会登记 `wl_surface.frame`；c6wl 每次 `wl_surface.frame`
  都占一个 `g_obj[]` 槽，且永不回收。Chromium 131 的
  `wayland_frame_manager.cc:37-38` 明确 `kMaxFramesInFlight=3`，并在
  `:490-497` 对每个 playback frame 调 `wl_surface_frame()`；512 帧后
  （60 fps 约 8.5 s；G5 的 `G5_SETTLE_SECONDS=8` 已接近）`obj_new` 失败，
  `pending_callbacks` 里的 id 查不到对象，`ev_done()` 不再发送；Chrome 等
  不到 frame done，停止 commit。这个不是“长稳才出现”的问题，**快速 G5
  也可能踩到**。
- 最小修复：
  1. `ev_done()` 发送 done 后调用 `obj_del(callback)`，并向 `wl_display`
     （id 1）发送 `delete_id`（事件 1，参数 callback id）：
     `send_msg(1, 1, &callback, 4);`
  2. `wl_display.sync` 的 callback 走同一路径；
  3. 若客户端销毁 callback（`wl_callback` 无请求，实际不会发），忽略。
- 影响：G5 首帧后稳定渲染、30 min 长稳都依赖它。**必须改。**

> 以上 5 项是当前静态代码可确认的 P0。它们都不需要新增 global，
> 也不需要改内核；全部是 `user/c6wl/c6wl.c` 内的小补丁。

### 2.6 wire 级缺口速查（供实现时对照）

| 对象 | 请求/事件 | opcode | c6wl 当前 | 级别 |
|---|---|---|---|---|
| `wl_output` | `mode` 事件第 1 参数 `flags` | event 1 | 发 0 | P0-1 |
| `xdg_surface` | `configure` 事件（须在 toplevel configure 之后） | event 0 | 先于 toplevel | P0-2 |
| `xdg_toplevel` | `configure` 事件 | event 0 | 后于 surface | P0-2 |
| `xdg_surface` | `get_toplevel` 请求（首 configure 应在首次 commit 后） | request 1 | 收到即 configure | P0-3 |
| `wl_surface` | `commit` 请求（首次无 buffer commit 触发 configure） | request 6 | 有，但被提前发过一次 | P0-3 |
| `wl_buffer` | `release` 事件 | event 0 | 不发 | P0-4 |
| `wl_display` | `delete_id` 事件（callback 用完后） | event 1 | 不发 | P0-5 |
| `wl_callback` | `done` 事件 | event 0 | 发，但不回收对象 | P0-5 |
| `wl_surface` | `enter` / `leave` 事件（参数只有 output，无 serial） | event 0 / 1 | 不发 | P1-1 |
| `wl_keyboard` | `modifiers` 事件 | event 4 | 不发 | P1-2 |
| `wl_pointer` | `frame` 事件（seat v5） | event 5 | 不发 | P1-3 |
| `wl_pointer` | `axis` 事件 | event 4 | 不发 | P1-4 |
| `wl_pointer` | `set_cursor` 请求 | request 0 | 忽略 | P1-5 |
| `wl_compositor` | `create_region` 请求 | request 1 | 不处理 | P1-7 |
| `wl_region` | `add`/`subtract`/`destroy` | request 1/2/0 | 无对象 | P1-7 |
| `wl_surface` | `set_input_region` / `set_opaque_region` | request 5 / 4 | 忽略 | P1-7 |
| `xdg_surface` | `get_popup` 请求 | request 2 | 不处理 | P1-6 |
| `xdg_wm_base` | `create_positioner` 请求 | request 1 | 不处理 | P1-6 |
| `wl_shm_pool` | `resize` / `destroy` | request 2 / 1 | 不处理 | P1-8 |
| `wl_surface` | `destroy` / `set_buffer_scale` / `damage_buffer` | request 0 / 8 / 9 | 忽略 | P1-8 |
| `wl_display` | `sync` 回调 | request 0 | 发 done，不 delete_id | P0-5 |

---

## 3. P1：不阻塞首帧，但会让 G5 输入/菜单/长稳不可靠

| # | 问题 | 位置/证据 | 最小修复 |
|---|---|---|---|
| P1-1 | 从未发 `wl_surface.enter`/`leave` | `c6wl.c:471-476` 只建 surface；Chrome 131 `wayland_surface.cc:959-985` 的 `OnEnter` 据此记录 `entered_outputs_` | 创建 surface 后若已有 `C6WL_T_OUTPUT` 对象，发 `wl_surface.enter(output)`（事件 0，body 4 字节 output id）；destroy 时发 leave（事件 1）。不要带 serial（Wayland 该事件无 serial） |
| P1-2 | 没有 `wl_keyboard.modifiers` | `c6wl.c:714-721` 只发 key；`wayland_keyboard.cc` 的 listener 有 `modifiers` | 在 keymap 之后、以及每次 EV_KEY 前后，按 `evdev` 的 Shift/Ctrl/Alt/Meta 状态发事件 4：`serial, depressed, latched, locked, group`；至少 depressed/latched/locked = 0 也能让 Chrome 状态机运行 |
| P1-3 | 没有 `wl_pointer.frame`，但 seat 通告 v5 | `c6wl.c:688-713` 只发 motion/button | seat v5 下，每批 pointer 事件后发 `wl_pointer.frame`（事件 5，无参数）。Linux 上 Chrome 当前即时派发，但协议/长稳需要 |
| P1-4 | 没有 `wl_pointer.axis`（滚轮） | `input_handle()` 只处理 `REL_X/Y`、`BTN_LEFT` | 处理 `REL_WHEEL`/`REL_HWHEEL`，发 `axis`（4）+ `axis_source`/`axis_stop`/`axis_discrete`（取决于 seat 版本）；鼠标 G5 可用滚动测试 |
| P1-5 | `wl_pointer.set_cursor` 未处理 | `C6WL_T_POINTER` 没有请求分支 | 至少解析并忽略（当前 default 也忽略，不会崩）；若要显示光标，需保存 cursor surface/hotspot，在进入 surface 时用它 |
| P1-6 | 没有 `xdg_surface.get_popup` / `xdg_wm_base.create_positioner` | `c6wl.c:516-539` 只处理 `get_xdg_surface`、`get_toplevel`、`pong` | 菜单/下拉框必需；最小实现：给 popup 一个独立 surface，按 positioner 的 x/y/w/h 合成；否则 Chrome 的菜单不会出现（主窗口不依赖） |
| P1-7 | `wl_region` 完全缺失 | `wl_compositor` 请求 1 未处理；`wl_surface.set_input_region`（5）、`set_opaque_region`（4）也未处理 | 至少为 `create_region` 建 dummy 对象并解析 `add/subtract/destroy`；否则输入区域/不透明区域全部按默认整面处理，菜单外点击行为不准 |
| P1-8 | `wl_shm_pool.resize/destroy`、`wl_surface.destroy`、`set_buffer_scale`、`damage_buffer` 缺失 | `c6wl.c:494-515` 只处理 `create_buffer`；`:541-590` 只处理 attach/damage/frame/commit | Chrome 在缩放/销毁/局部重绘时会发这些请求；当前被静默忽略，短时可用，长稳/缩放会泄漏或错位。至少解析参数并正确释放对象 |
| P1-9 | `accept()` 只接受一个客户端 | `c6wl.c:803-804` | 改成循环 accept + 客户端数组；Chrome 重启/多进程场景可能需要重连。单次 G5 可暂不修，但 P1 |
| P1-10 | `write()`/`sendmsg()` 没有 `MSG_NOSIGNAL`，Chrome 崩溃时 c6wl 被 SIGPIPE 杀 | `c6wl.c:171`、`:211` | `main()` 里 `signal(SIGPIPE, SIG_IGN)`，或改用 `send(..., MSG_NOSIGNAL)`；否则 Chrome 一崩，compositor 也退出，无法保留画面/长稳日志 |
| P1-11 | keymap fd 没设 `MFD_CLOEXEC` | `c6wl.c:629` `memfd_create("c6wl-keymap", 0)` | 当前 c6wl 不 exec，无立即影响；加 `MFD_CLOEXEC` 更规范 |
| P1-12 | `wl_output` 没有 `scale` 事件 | `ev_output()` `:278-295` 只发 geometry/mode/done | 单输出 scale=1 时 Chrome 默认 1，可不发；若接高 DPI，发事件 3 `scale=1` |

---

## 4. P2：可选协议/兼容性增强（不要提前 advertise）

原则：**没有实现的 global 不要 advertise**。Chromium 131 对被通告但不完整
的接口会比“没有该接口”更积极使用，反而增加崩溃面。当前 c6wl 只通告 7 个
global 是正确的保守策略。

| # | 接口/行为 | 结论 |
|---|---|---|
| P2-1 | `zxdg_output_manager_v1` | 不实现时 Chromium 131 用 `wl_output.done` 回退，单输出 OK；要实现则需 1..3 版本 + `zxdg_output_v1.logical_position/logical_size/done` |
| P2-2 | `zxdg_decoration_manager_v1` | 不实现时 Chrome 走 CSD（当前 800×600 测试页不需要装饰）；实现后要处理 `xdg_toplevel_decoration` mode |
| P2-3 | `wp_viewporter` / `wp_fractional_scale_manager_v1` | scale=1 + 整数缩放可不用；实现后 Chrome 会走 per-surface scale 路径，G5 无收益 |
| P2-4 | `wp_presentation` | 不实现 Chrome 用默认 frame timing；长稳帧率统计可后续加 |
| P2-5 | `wp_single_pixel_buffer_manager_v1` | 光标/纯色优化，非必需 |
| P2-6 | `zwp_linux_dmabuf_v1` / `wl_drm` / `zwp_linux_explicit_synchronization_v1` / `wp_linux_drm_syncobj_manager_v1` | `--disable-gpu` + wl_shm 软件路径不需要；**不要 advertise**，否则 Chrome 可能尝试 dmabuf 路径 |
| P2-7 | `xdg_wm_base` v4/v5（`configure_bounds`、`wm_capabilities`） | v2 足够基本窗口；提升版本前先实现对应事件 |
| P2-8 | `wl_surface.damage_buffer`(9)/`set_buffer_scale`(8)/`offset`(10) | v4 客户端会发；忽略不崩，但局部/缩放不精确 |
| P2-9 | `wl_data_device` 剪贴板/DnD（`data_offer`/`selection`/`drop` 等） | 当前 dummy device；G5 键盘输入不依赖 |
| P2-10 | `wl_output.geometry` 的 physical_width/height 发 800/600（mm） | 当前 `c6wl.c:283` 把像素当毫米；应改真实 mm 或 0，纯元数据问题 |
| P2-11 | `wl_keyboard.repeat_info`（事件 5） | 无它时 Chrome 用自己的重复逻辑；可后补 |
| P2-12 | `wl_seat` 触摸 capability / `get_touch` | 当前只通告 pointer+keyboard，Chrome 不会请求 touch；不要虚报 |
| P2-13 | `wl_surface.frame` 的 done 发送时机 | c6wl 在 `composite()` 后立即 done，不是“帧提交后”；G5 只要求可见/输入，可接受；长稳可改成 vsync 节拍 |

---

## 5. guest 接入片段（建议给主代理）

当前 `tests/t_iso_alpine.c6` 没有 `g5-ready` 生产者，因此
`tools/check-linuxabi-g5.sh` 必然在“等 `g5-ready` 超时”分支 FAIL；这正是
TDD 的 RED。建议在 `C6OS_CHROME` 或新增 `C6OS_G5` 分支里加入：

```sh
export XDG_RUNTIME_DIR=/run/user/0;
mkdir -p /run/user/0 /dev/shm;
chmod 700 /run/user/0;
# 1) 先起 compositor（必须在 Chrome 之前）
/usr/bin/c6wl --socket=/run/user/0/wayland-0 --fb=/dev/fb0 \
  --input=/dev/input/event0 --width=800 --height=600 &
C6WL_PID=$!;
sleep 1;
# 2) Chrome：Wayland + 软件渲染 + 800x600 测试页
/usr/lib/chromium/chromium --ozone-platform=wayland \
  --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --disable-breakpad --disable-crash-reporter \
  --no-first-run --no-default-browser-check \
  --user-data-dir=/tmp/chrome --disk-cache-dir=/tmp/chrome/cache \
  --js-flags=--max-old-space-size=256 \
  --window-size=800,600 \
  'data:text/html;base64,PGJvZHkgc3R5bGU9Im1hcmdpbjowO2JhY2tncm91bmQ6I2ZmMDAwMCI+PHNjcmlwdD5hZGRFdmVudExpc3RlbmVyKCJrZXlkb3duIiwoKT0+ZG9jdW1lbnQuYm9keS5zdHlsZS5iYWNrZ3JvdW5kPSIjMDBmZjAwIik8L3NjcmlwdD48L2JvZHk+' &
CHROME_PID=$!;
sleep 5;
echo g5-ready;
# 3) 每秒/每 10 秒采样 RSS（长稳脚本识别 g5-rss=<KB>）
while kill -0 "$CHROME_PID" 2>/dev/null; do
  rss=$(awk '/VmRSS/{print $2}' /proc/$CHROME_PID/status 2>/dev/null);
  [ -n "$rss" ] && echo "g5-rss=$rss";
  sleep 10;
done;
echo g5-done
```

要点：

- **c6wl 必须先起**，并等 socket 出现；当前 `sleep 1` 是保守写法，主代理可
  改成轮询 `/run/user/0/wayland-0`（或让 c6wl 打印 ready 行）。
- **`--input=/dev/input/event0` 必须指向键盘设备**；QEMU 下键盘/鼠标可能是
  两个 event 节点。若 event0 是鼠标，`sendkey a` 不会进 Chrome；需要确认
  G2 的 `/dev/input` 枚举，或给 c6wl 增加多输入源（P1，不在本次改动）。
- `g5-ready` 建议在 Chrome 启动并 `sleep 5` 后打印；更严格的做法是让 c6wl
  在首帧合成后打印（当前 c6wl 无此标记，需主代理加一行，或由外部延迟判断）。
- 长稳脚本识别 `g5-rss=<KB>`；guest 侧也可用 `/proc/<pid>/status` 的
  `VmRSS`。`g5-done` 在 Chrome 提前退出时出现，长稳脚本会判失败。
- 测试页是红色背景 + `keydown` 改绿色，供
  `ppm_check.py --region-color` 和 `--diff` 断言；G5 脚本发送 QEMU
  `sendkey a` 后应看到绿色。

### 所需打包位置

| 文件 | guest 路径 | 来源/说明 |
|---|---|---|
| `c6wl` | `/usr/bin/c6wl` | `build/x86/c6wl.elf`（静态链接，G4 已验证可跑） |
| Chromium | `/usr/lib/chromium/chromium` | 已存在 |
| Chromium 依赖 | `/usr/lib/chromium/`、`/usr/share/x11/xkb` | 当前 chrome rootfs 已含 |
| Wayland socket 目录 | `/run/user/0`（0700） | kScript 创建 |
| 共享内存 | `/dev/shm` | kScript 创建（memfd 路径为主） |
| 输入设备 | `/dev/input/event0` | G2 设备层提供；内容需确认是键盘 |
| framebuffer | `/dev/fb0` | G2 设备层/VBE |

建议 Makefile 集成（本次未改，避免触碰既有构建逻辑）：

```make
$(CHROME_ROOT)/usr/bin/c6wl: $(G4_ELF)
	@mkdir -p $(dir $@)
	cp $< $@
```
并把该文件加入 `CHROME_CPIO` 依赖；`x86-chrome` 目标里追加依赖即可。
若不想复制 `c6wl`，可新增 `user/c6g5demo.c`：`fork()` 子进程跑
`c6wl_main`，父进程等 socket 后 `execv("/usr/lib/chromium/chromium", ...)`；
但**目前没有加进 Makefile**，本次也未写该文件（无 Makefile 打包路径的
新 C 文件会成为死代码）。

---

## 6. 本次新增/修改的文件

| 文件 | 状态 | 用途 |
|---|---|---|
| `tools/qemu_gui.py` | 新增 | 纯 stdlib QEMU 封装：`Qemu`（启动/monitor/sendkey/screendump/wait_serial）、`PPM`（P6 解析/像素/区域/diff）、`--selftest`（10 项，不启动 QEMU） |
| `tools/ppm_check.py` | 扩展 | 保留 `--file/--pixel x,y,r,g,b[,tol]/--nonblank`；新增 `--image` 别名、`--pixel x,y=#RRGGBB[,tol]`、`--region`、`--region-color`、`--diff/--diff-rect/--diff-min-pixels/--diff-tol` |
| `tools/check-linuxabi-g5.sh` | 新增 | 快速 G5：`make x86-chrome` → KVM QEMU（`-m 3072 -vga std -display none -fw_cfg...`）→ 等 `g5-ready` → screendump → 红色测试页/`sendkey a` 绿色断言；失败保留 artifacts |
| `tools/check-linuxabi-g5-long.sh` | 新增 | 30 min 骨架：常量区阈值、`G5_LONG_SECONDS` 覆盖、`g5-rss=` 采样、基线/峰值/增长判定、提前退出检测 |
| `Makefile` | 追加 | 仅追加 `.PHONY: check-linuxabi-g5 check-linuxabi-g5-long` 与两条规则，未改任何既有行 |
| `docs/linux-abi-g5-wayland-gaps.md` | 新增 | 本文 |

**未改**：`linux/`、`port/`、`user/c6wl/`、`tests/t_iso_alpine.c6`、既有 C 源。
**未 commit**：按要求不提交，留给主代理合并。

---

## 7. 宿主侧自测证据

### 7.1 `qemu_gui.py --selftest`

```
$ python3 tools/qemu_gui.py --selftest
PASS: qemu_gui selftest（10/10 checks）
```

覆盖：P6 基本像素、注释/CRLF、16-bit maxval 缩放、坏 magic、截断、
region_nonblank/region_color、diff、QEMU argv（`-vga std -display none
-fw_cfg name=opt/c6rootfs,file=...`）、wait_serial 追加日志、
假 monitor socket 的 `monitor_cmd`。

### 7.2 语法/编译检查

```
$ bash -n tools/check-linuxabi-g5.sh && echo OK
$ bash -n tools/check-linuxabi-g5-long.sh && echo OK
$ python3 -m py_compile tools/qemu_gui.py tools/ppm_check.py && echo OK
$ make -n check-linuxabi-g5 check-linuxabi-g5-long
bash tools/check-linuxabi-g5.sh
bash tools/check-linuxabi-g5-long.sh
```

`shellcheck` 在本机未安装，因此用 `bash -n` 作为最低语法门禁。

### 7.3 `ppm_check.py` 新旧接口合成数据回归

用 4×3 合成 PPM（左半红、右半绿）验证：

```
--file a.ppm --min-w 4 --min-h 3 --nonblank --pixel 0,0,255,0,0,0
--image a.ppm --pixel 0,0=#ff0000,0 --region 0,0,4,3,0.4,0 \
  --region-color 0,0,4,3,0,255,0,0.4,0
--file a.ppm --diff b.ppm --diff-rect 0,0,4,3 \
  --diff-min-pixels 1 --diff-tol 0
--file c.ppm --pixel 0,0=#ff8000,2   # 16-bit maxval
```

均 PASS；错误像素/缺失文件分别返回 1/2，保持旧退出码约定。

### 7.4 为什么没有运行 QEMU/make

另一代理正在用 CPU/QEMU 调 guest Chrome SIGSEGV；本次只跑 Python 自测和
`bash -n`，没有启动 KVM QEMU，也没有重新编译内核。按当前 guest 状态
（无 `g5-ready` 生产者 + Chrome 真实浏览器模式崩溃），
`check-linuxabi-g5.sh` 会如实打印：

```
FAIL: linuxabi-g5（guest kScript 尚未接入 g5-ready（tests/t_iso_alpine.c6））
```

如果以后 guest 已打印 `g5-ready` 但 Chrome 崩溃/窗口不出现，则会走
“等待 g5-ready 超时（300s）”或“首帧像素断言失败”分支。两种都是 RED；
等 c6wl 的 P0 修复和 guest kScript 接入后，同一脚本应转 GREEN，无需改断言。

---

## 8. 建议实施顺序（给主代理）

1. **先修 c6wl P0**（全部在 `user/c6wl/c6wl.c`）：
   - `:290` flags `1u`；
   - `ev_configure()` 顺序（toplevel 先、surface 后）；
   - 删除 `get_toplevel` 里的提前 `ev_configure()`；
   - `composite()` 末尾 `wl_buffer.release`；
   - `ev_done()` 删除 callback + `wl_display.delete_id`。
2. **打包 c6wl 到 guest `/usr/bin/c6wl`**，加 `--input=/dev/input/event0`。
3. **接 guest kScript `g5-ready` / `g5-rss=`**（片段见 §5），先跑
   `G5_SKIP_BUILD=1 bash tools/check-linuxabi-g5.sh` 快速迭代。
4. 再修 P1 的 `wl_surface.enter`、`wl_keyboard.modifiers`、
   `SIGPIPE`；跑 `G5_LONG_SECONDS=120` 的快速长稳。
5. 崩溃修复后（另一代理）再跑默认 30 min 长稳，按实测调整
   `G5_LONG_RSS_MAX_MB` / `G5_LONG_RSS_GROWTH_PCT`。
---

## 2026-11-28 第四轮（把两个 CHECK 定位到内核 ABI 缺口）

这一轮先用控制变量法排掉了"Chrome 参数"这条路：`--no-zygote`、
`--single-process --no-zygote`、`--disable-features=...`、crashpad 关闭组都
**不能**消除 browser 的崩溃；`--headless=old` 只是换了一个崩溃地址。所以问题
在内核侧，不在 GPU/V8/feature。

### 0. 复现基址（先纠正一个算错的偏移）

日志里 `ripvma=0x13c9000-0xcca1000` 与 ELF 的 `p_vaddr=0xfc9000` 相减得到
**装载基址 0x400000**。于是：

```
guest 地址 = 0x400000 + ELF 虚拟地址
文件偏移   = ELF 虚拟地址 - 0x1000   (LOAD#3: p_offset=0xfc8000, p_vaddr=0xfc9000)
=> 文件偏移 = guest 地址 - 0x401000
```

按这个换算复核四个崩点（zygote 的两个 0x8663a91、browser 的 0x65d7bf6、
`--headless=old` 的 0x4481c41 与 0x68a0fbe），**全是 `cc 0f 0b`
（`int3; ud2`）的 `IMMEDIATE_CRASH` 蹦床**。之前"rip-1 处不是 0xcc、文本页
被改写"的结论是把 guest 地址直接当 ELF 虚拟地址比了，**错在漏加 0x400000**；
`#BP` 压入的是 int3 的下一条指令，所以 `rip-1` 才是那个 `0xcc`。

### 1. zygote / renderer：`/proc/<pid>/task` 的 `st_nlink`（已修）

`0x8663a90` 那个蹦床的调用者反汇编出来是
`sandbox/linux/services/thread_helpers.cc::IsSingleThreadedImpl`：

```
0x8263940:  push %rbp; ...; mov %fs:0x28,%rax        ; 有 canary，说明是正常函数
0x8263970:  call 0x82644b0                            ; openat(dir, ...)
0x82639dd:  jbe 0x8263a90                             ; <= 2 就跳 int3;ud2
0x8263a22:  cmp $0x3,%rbx                             ; return st_nlink == 3
```

`%rbx` 来自对已打开目录 fd 的 `fstatat(fd, "self/task", &st, 0)` 里的
`st_nlink`。Linux 的目录 `st_nlink` 是 **2 + 子目录数**；`/proc/<pid>/task`
就是 **2 + 线程数**，单线程进程恰好是 **3**（也就是它用来判断"单线程"的那个
值）。c6os 的 `linux/fs.c::fill_stat()` 对所有路径硬编码 `st_nlink = 1`
（`statx` 也是 1），于是这条 CHECK 每次必炸。

修法：`lx_fs_statat` 的 procfs 目录分支按路径算 nlink——`/proc/<pid>/task`
（含 `/proc/self/task`）取 `2 + lx_proc_thread_count(pid)`（拿不到时按单线程
的 3），其它 proc 目录取 2；`lx_fs_statx` 不再硬编码 1，改成沿用 legacy
stat 的 nlink（u64@16 → u32@16）。

### 2. browser：`ProcessSingleton` 的启动 CHECK（待修）

browser 崩的 `0x65d7bf6` 落在 `chrome/browser/process_singleton_posix.cc`
一带（相邻 rodata 有 `Failed to bind() `、`readlink failed` 等字符串）。它的
冷块里同样有 `je/jne` 直跳裸蹦床，比较值里出现过 `0x1c0`（= 0700），很像对
singleton socket 文件的 **类型/权限/ino** 检查。方向：`bind()` 建出来的路径要
表现为 `S_IFSOCK`、mode 0700、同一 socket 的 ino 稳定，并且 `fstatat`/`stat`
两条路径给出一致结果。这一条还没动。

### 3. `--headless=old` 暴露的第三个缺口：memfd 读写 fd 的 inode

老 headless 走另一条启动路径，日志里先出现
`platform_shared_memory_region_posix.cc(260) Writable and read-only inodes
don't match; bailing`。也就是说同一个 memfd/shm 的读写两个 fd，`st_ino`
必须相同——我们的实现现在不一致。这一条也还没动。

### 4. 并行查出来的 busybox 回归（与 G5 无关，但同一批内核改动引入）

`check-alpine-busybox` 从 PASS 变成 610 处失败并中止。基线
（`7a9d9f1^`）在同一台机器上跑是 `PASS: alpine busybox（A 段 304 applet × 2
派发形式 + F 段 150 条功能验证）`，所以是回归。根因：`7a9d9f1` 把 **CR0.WP
从开机就打开**（内核写用户只读页也会 #PF），于是内核里"直接拿用户指针当普通
指针 memcpy"的写路径，在目标页不是 COW 只读页时会触发内核态 #PF 并停机
（日志：`!! CPU 异常 vec=14 err=3 cs=8 rip=0x28dc4 cr2=0x7fefffffd030`，
rip 落在 copy-to-user 助手里）。Linux 的正确语义是返回 `-EFAULT`。修法：
在写用户缓冲前做写权限探测（COW 先私有化），不可写就 EFAULT，而不是让内核
停机。

## 2026-11-28 第五轮（第二个启动 CHECK 修好，Chrome 明显往前走了）

### 2'. browser 的 ProcessSingleton CHECK：权限位（已修并验证）

上一轮从 0x61d7bf6 的守卫反汇编看到两个条件，这一轮把 0x61d7750 起的代码
读全了，是标准的：

```
61d7750:  movl $0x0,-0x214(%rbp)      ; int mode = 0
61d7757:  mov  %r14,%rdi              ; path（std::string::c_str）
61d775d:  call ...                    ; c_str()
61d7763:  lea  -0x214(%rbp),%rsi      ; &mode
61d776a:  mov  %rax,%rdi
61d776d:  call 0x6459760              ; bool GetFilePermissions(path, &mode)
61d7775:  je   0x61d7bf5              ; CHECK(...)
61d777b:  cmpl $0x1c0,-0x214(%rbp)    ; CHECK_EQ(mode, 0700)
61d7785:  jne  0x61d7bf5
```

也就是说 Chrome 建完 user-data-dir / singleton 路径后，**要求它的权限位是
0700**。而 c6os 的 `lx_fs_mkdirat()` 里第一行就是 `(void)mode;` —— **mkdir 的
mode 参数被直接丢掉**，VFS 只回默认的 0755，于是这条 CHECK 必炸。chmod 也
是 no-op（`(void)mode`，只做存在性校验），所以 Chrome 后续的收窄也无效。

修法：在 `linux/fs.c` 里加一张小的 **path→mode 覆盖表**：

- `mkdir` 成功后把用户请求的 `mode & 07777` 记进去（key 去掉前导 `/`，
  和 stat 分支的 vpath 对得上）；
- `chmod`（含 `fchmodat`）真正把 mode 落到这张表，而不是 no-op；
- `stat`/`statx` 在 VFS 分支里用 `mode_ov_apply_()` 把表里的权限位和
  VFS 给的文件类型位拼起来。

实测（KVM，chrome.iso）：
- 日志里第一次出现 `[unix] bind /tmp/.org.chromium.Chromium.OkLgfm/SingletonSocket node-ok`；
- 原来的 `rip=0x65d7bf6` 崩溃消失；
- Chrome 继续跑出 `address_tracker_linux.cc(216) Could not create NETLINK
  socket`、`udev_watcher.cc(51)`、`bus.cc(407)` 这些"功能不可用"的错误，
  也就是说它已经过了启动期最前面的那两道闸。

### 4'. 第三个 CHECK：一个被当成 noreturn 的空实现

修完上面两条之后，新的崩点是 browser 的一个线程（pid=26, tgid=4）：
`rip=0x68a0fbe`。按 base=0x400000 换算成 ELF 虚拟地址 0x64a0fbe，代码是：

```
64a0fa0: push %rbp; mov %rsp,%rbp; sub $0x10,%rsp
64a0fa8: mov %rdi,0xd29ea70(%rip)     ; 把参数存进一个全局
64a0faf: mov %rdi,-0x8(%rbp)
64a0fb3: lea -0x8(%rbp),%rdi
64a0fb7: call 0xfcbe20                ; 符号表里这个地址是 malloc_stats
64a0fbd: int3                         ; 调用返回后落到这里
64a0fbe: ud2
```

而 `0xfcbe20` 的实现是 6 个字节：`push %rbp; mov %rsp,%rbp; pop %rbp; ret`
——**一个直接返回的空函数**（readelf 显示该地址是 6 字节的 `malloc_stats`）。
编译器在 call 之后只放了 `int3; ud2`（没有 epilogue），说明它认为这个调用
不会返回；实际却返回了，于是执行流掉进 int3。

下一步要查的是：0x64a0fa0 这个函数是谁（调用者/那个全局的用途），以及
0xfcbe20 在 Alpine 的 chromium 里到底应该是什么符号（很可能是被 ICF/别名
折叠进来的 noreturn 桩）。这条不解掉，Chrome 还会在这里崩。
