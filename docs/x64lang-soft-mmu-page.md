# x64-alpine 页面：x64lang 软 MMU 落地 + 日志默认关闭

状态：执行计划，2026-12-04。目标站点 `https://c6lang.github.io/c6os/`
（源：`web/x64-alpine/`，由 `.github/workflows/pages.yml` 从 `web/x64-alpine`
构建后发布）。

## 目标

1. 页面携带的 x64lang 提升客户机改为**软 MMU 构建**：lift 时 `--soft-mmu`，
   链接时 `-DX64_SOFT_MMU=1` 并加入 `wasm/x64_mmu.c`。软 MMU 提供真实
   4 KiB 页表、`mprotect` 权限、COW 写时复制与页 fault 语义；默认（非 MMU）
   构建保持不变。
2. 页面/worker 的主机日志（`[c6os]` 引导行、adaptor 的 fork/execve 调试行、
   `console.log`）**默认关闭**；`__C6OS_PAGE.debug=true` 或 URL `?debug=1`
   时全部恢复。致命错误仍然显示在页面错误条与 console。

## 资产与可重建性（2026-12-05 现状）

出货产物的唯一权威记录是 `docs/PROVENANCE.md`（机器可读）。下表由它生成，
`make check-wasm-provenance` 逐字节校验；不要手改，重建后跑
`make check-wasm-provenance-update` 重新钉住：

<!-- provenance:table:begin -->
| artifact | bytes | sha256 |
| --- | ---: | --- |
| `web/x64-alpine/build/busybox-sh-uya.wasm` | 11,346,777 | `e2edd99ddf121b1d343114ab8bfc84fd28ff36c954cc4167f7a3cbae6d6a9f54` |
| `web/x64-alpine/build/uya-agent-tui.wasm.gz` | 15,769,072 | `413d1823fc3de6738f7a95992808e0e5c6a8fdb826c8765a4438997125e38762` |
| `build/uya-agent-tui.wasm` (inflated from the shipped `.gz`; not committed) | 172,940,902 | `5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067` |
| `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 556,732 | `a6f943da3b0f07bcf1138cd545b8957fc1510b230029d483758cd3dbc487bb53` |
| `web/x64-alpine/image/manifest.json` | 71,879 | `c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e` |
| `web/x64-alpine/image/image.bin` | 8,297,278 | `64327505bcfc30c828e68a3f1015f269ff50645747dd6803887eb0fcd521e7b1` |
<!-- provenance:table:end -->

**当前 x64lang 树不能重建这个客户机。** 本机 `~/x64lang` 在 `main`
`0e7770b760855a3700b4a21e37e368e04a0411ee`：没有 `wasm/x64_mmu.c`，且
`grep -c X64_SOFT_MMU wasm/x64_runtime.c` = **0**，lift/link 路径上也没有
`--soft-mmu`。本文早先记录“当前树含 `--soft-mmu`、`wasm/x64_mmu.c`”
（`/tmp/x64lang-x4d-w2c`）已不成立——那棵树同样没有 `wasm/x64_mmu.c`，
`X64_SOFT_MMU` 出现 0 次。

出货产物来自按内容固定的快照，而不是某个 git checkout：

- `/tmp/sig-verify/base/x64lang`：`wasm/x64_runtime.c` sha256
  `dd4a2f31ffb41b5072ee0e71fe8a5272…`（198,216 B）、`wasm/x64_mmu.c`
  sha256 `c99fa0ce2b9bef231453336cdca8cf9a…`（168,906 B）、
  `src/x64/lift.c6` sha256 `1360b5e2…`、`build/x64lang` sha256 `710f6581…`。
- 在快照上按顺序叠加仓库内补丁：`signal-engine.patch`（已在快照中）→
  `tools/x64lang/patches/msg-sendmsg-recvmsg.patch`（`04d33f9c…`）→
  `tools/x64lang/patches/sigframe-rsp-parity.patch`（`5f116d8a…`）。
- 输入 IR：`/tmp/guest-tty/busybox-tty-layout.ll`，sha256 `2563d1f8…`，
  107,570,659 B（BusyBox 1.38.0 x86_64-musl 经 `--lift-all --soft-mmu`）。
- 工具链：clang / wasm-ld **19.1.4**（Deepin，`/usr/lib/llvm-19/bin`），
  node **v24.13.1**。

### 客户机重建配方（今天实测可复现出货字节）

```sh
patch -p1 < tools/x64lang/patches/msg-sendmsg-recvmsg.patch    # 04d33f9c…
patch -p1 < tools/x64lang/patches/sigframe-rsp-parity.patch     # 5f116d8a…
sh tools/x64lang/build-guest-fast.sh \
  --ir /tmp/guest-tty/busybox-tty-layout.ll \
  --out web/x64-alpine/build/busybox-sh-uya.wasm \
  --opt Oz --split auto --jobs 8 \
  --runtime-dir /tmp/sig-verify/base/x64lang/wasm \
  --asyncify --cache-dir /tmp/sig/cache
```

`--split auto` 是配方的一部分：脚本用**未解析**的 `--split` 字符串做对象
cache 的 salt，写成 `--split 0` 会换 salt、重新编译 102.6 MB IR，产物功能
等价但字节不同。实测 301.8 s，`IR` / `x64_runtime` / `x64_mmu` 三个目标文件
全部 cache HIT，产物逐字节等于出货的 11,060,056 B / `3ac7e279…`。

历史证据（保留）：`/tmp/c6os-x4d/build/busybox-sh-mmu-all2.wasm`（3.19 MB）
在旧 c6os 内核上能跑 `echo hi`，随后在 `ls` 的间接控制流上报 reason 4；那是
**旧内核/旧 lift 组合**，不是软 MMU 的必然失败。

## 分解

### R1 可行性构建（并行）

- **A. BusyBox 软 MMU 客户机**：在 `/tmp` 独立目录用当前树重建
  `busybox-full-lift.elf` → `--soft-mmu --lift-all` → 软 MMU 链接 → asyncify；
  用 `tests/x4d/test-x4d.mjs`（`GUEST=` 覆盖）和仓库副本的
  `web/x64-alpine/tests/smoke-shell-agent-node.mjs` 验证
  `echo hi` / `ls /` / fork / execve / wait4。
- **B. uya-agent TUI 软 MMU 模块**：`/home/winger/.local/bin/uya-agent` 用当前
  树 lift（优先 reachable-only，必要时 `--lift-all`）+ `--soft-mmu`，链接
  `-DX64_LINUX_ABI=1 -DX64_SOFT_MMU=1`（无 fork），在仓库副本中替换
  `uya-agent-tui.wasm`/`.gz` 后跑 shell→`uya-agent` TUI smoke。若 lift/link/运行
  不可行，如实报告并保留旧 agent（范围降级需记录，不得谎报）。
- **D. `top` / `ifconfig` 修复**（用户报告，独立于 MMU）：在适配器层补齐
  x86-64 `SIOCGIFCONF`/`SIOCGIF*` 与无 relay 的控制 socket；补齐
  `sysinfo(99)` 或修正 `/proc/meminfo`/stdio 读路径，使 `top -b -n 1` 不除零、
  交互 `top` 可退出；用 Node harness + （可行时）Chromium 验证，并同时覆盖
  非 MMU 与软 MMU 客户机。
- **C. 日志默认关闭**：`web/page.js` + `web/worker.js` 增加 debug 开关（默认
  `false`，支持 `__C6OS_PAGE.debug` 与 `?debug=1`）；默认不向 xterm 写主机
  引导行、不 `console.log`；`fail()`/error 路径保留。验证默认 silent、
  debug 恢复，且现有 smoke 不回归。

### R1-D 追加需求（用户 2026-12-04 报告）

页面上的 x64 BusyBox `top` 与 `ifconfig` 不可用，已用 Node harness 复现：

- `ifconfig`（无参数）：浏览器上 `ioctl 0x8912 failed: Not a tty`；无 relay 的
  Node 上 `ifconfig:: Function not implemented`（`socket(41)` 直接 -ENOSYS）。
  根因：适配器的 `sysIoctl` 只处理 TTY 请求，socket 请求原样转给 c6os wasm
  内核，`wasm_syscall.c6` 对未知 ioctl 返回 `-ENOTTY`；且无 relay 时没有可用
  的控制 socket。参考实现：`tools/wasm-linux/linux-host.mjs` 的
  `sysIfIoctl`（wasm32 布局）与 `linux/socket.c lx_sock_ioctl`（语义）。
- `top -b -n 1` / `top`：guest trap at `0x000000000102c719` reason 2
  (divide error)，映射到 `busybox-full-lift.elf` 的
  `display_process_list` (`procps/top.c:700`)：
  `pmem_scale = UPSCALE*(1U<<(BITS_PER_INT-11)) / total_memory`，而
  `display_header()` 读到的 `/proc/meminfo` MemTotal 为 0。`cat /proc/meminfo`
  经 raw read 正常（相对路径 cwd 也可用），所以嫌疑在 stdio 读/解析或
  `sysinfo(99)`（内核明确返回 -ENOSYS）；`top` 的内存行全 0 后整数除零。
  交互 `top` 还需确认不是卡死（worker 线程同步模型）。
- 该 trap 在非 MMU 基线（`/tmp/tools-parity-bb/busybox-full-sysinfo.wasm`）
  同样出现，非软 MMU 引入，属既有 c6os 内核/适配器缺口。

### R2 集成

- 将 A/B 产物写入 `web/x64-alpine/build/`，更新 `README.md` 的 sha256/字节数
  与 `docs/c6os-x4d-real-process.md` 的 provenance（若适用）；agent 的 `.gz`
  用 `gzip -9 -n` 重压。
- 全量验收：`smoke-shell-agent-node`、`smoke-pipe2-node`、
  `check-full-applets-node`、`tests/x4d/test-x4d.mjs`、
  `tests/x4d/test-proc-tables.mjs`、Chromium `check-shell-agent.mjs`、
  `node tools/wasm-browser/build-x64-alpine.mjs --root <tmp>`。

### R3 文档与提交

- 记录 MMU 语义/剩余边界（无跨实例 COW 共享、仍无硬件 MMU）；每个通过验收
  的任务单独提交。

### R4 x64lang 软 MMU 全程加速（用户新增，1-6 全做）

范围：`docs/archive/x64lang-software-mmu-cost.md` 的 “Optimization paths, in priority
order” 1-6，在 W2c（内联 L1 1024 direct-mapped + 内联 2 MiB block L2 + C 4-way
TLB + page walk）基础上补齐并量化：

1. **非 MMU 快窗口 / 惰性检查**：未被 mprotect/COW 触及的窗口保持单次
   range compare（不查页表/TLB），首次需要保护时才切到 checked 模式；
   开关必须是 per-context（不能是全局，页面上每个进程一个实例）。
2. **内联 TLB 补全**：评估 4-way fast L1 / 容量与冲突；冷 1024 页与 8 MiB
   wide 用例的 p50/p95 不退化。
3. **2 幂对齐窗口 + guard pages**：image/stack/heap/mmap 窗口按 2 的幂对齐，
   用 mask/compare 验证整窗；guard 页吸收越界。涉及 guest 布局，需全量回归。
4. **Huge software pages（64 KiB/1 MiB）**：image 与大型 mmap 使用大页 PTE，
   mprotect 按块更新；4 KiB 只留给需要的页。
5. **稀疏权限表 / dirty bitset**：mprotect/COW 用区间 bitset 更新，不建
   每页对象；COW 只复制 mapped/dirty 页。
6. **COW 而非全快照**：x64lang 侧共享只读页、写时复制并维护 refcount；
   页面适配器仍是“每进程一个实例 + 全内存快照”，跨实例 COW 不生效，
   这一点必须在文档里如实保留（不宣称页面 fork 已 COW）。

验收（每项与合并后都要有）：
- x64lang 树内的 `tests/mmu_sw.sh` 全 PASS（该套件在 x64lang 仓库里，**不在本
  仓库**；当时基线 207 ok）且新增用例覆盖该项。
- 基准：hot 8 pages / cold 1024 pages / wide 8 MiB / mprotect，p50/p95
  ns/access；与 W2c 基线对比，不达标要如实报告。
- 默认（非 soft-mmu）构建的 lifted IR / wasm 与基线逐字节一致。
- wasm 体积预算与页面客户机体积/内存记录。
- 合并后重建 `web/x64-alpine/build/busybox-sh-uya.wasm`（必要时 agent），
  重跑页面全量验收（x4d/proc-tables/top-ifconfig/smoke/Chromium）。

## 进展记录

> 本节按日期保留当时的构建/验收记录，其中的大小、sha256 与 applet 数是**当时
> 产物**，不是当前发布值；当前出货产物的唯一权威值见顶部产物表与
> `docs/PROVENANCE.md`（`make check-wasm-provenance` 校验）。文中 `tests/…`、
> `/tmp/…` 路径指当时的 x64lang 工作树，不在本仓库。

### R1-A 初版（2026-12-04，已被最终产物取代）

- 软 MMU BusyBox 客户机构建成功：`/tmp/c6os-softmmu-shell/build/busybox-softmmu-async.wasm`
  9,308,258 B，sha256 `4a2e2e320d2449df489c7a55cf57f7cb294a0aa32f3bc48e20be056ba950accf`。
  lift `--lift-all --soft-mmu`（IR 93.2 MB，7 s），链接 177 s，asyncify 251 s；
  imports 恰为 `linux.syscall` + 7 个 `env.__x64_host_*`。
- 验证：`test-x4d` forkCount=1/execCount=1/wait4Status=0、真实 `/` 列表；
  47 applets；agent TUI smoke、pipe2 smoke、full-applet check 全 PASS。
- 观察：wasm 体积 4.90→9.31 MB（+90%）；初始内存 34,865,152→35,454,976 B；
  跨进程 COW 共享仍不生效（每进程实例 + 快照模型）。`top` 除零 trap 在非 MMU
  基线同样存在（见 R1-D）。

### R1-B 初版（2026-12-04，已被最终产物取代）

- agent TUI 软 MMU 构建成功：`/tmp/c6os-softmmu-agent/build/uya-agent-mmu.wasm`
  98,253,325 B，sha256 `553e738c1978c6caa5ac95d7a29bc887aa8cb6795fac29bf8ecb2fc52757e565`；
  gzip `-n` 10,067,808 B，sha256 `f77d647d48685cb49d1622bfbe5209ad8dd6e69dc90417f609d532edafc161bd`。
  lift reachable-only（IR 1.02 GB，100 s；`functions=7872 instructions=814380
  skipped=90`），clang 链接 37m05s（cc1 VmHWM ~18.6 GiB），imports 恰好 1 条
  `linux.syscall`；IR 含 ~90 万处 `x64_mmu*` 调用，确为真软 MMU。
- 必须沿用 shipped agent 的 `-DX64_LINUX_ABI_ARGV -include argv-agent-tui.h`
  （argv 在编译期烘进 guest；否则 TUI 没有 `--tui` 参数）。
- Node smoke（替换 agent + gz 后）：真实 TUI 首屏、Ctrl-C 回 shell、
  `moduleRuns.rc=0`、无 trap，`PASS`；pipe2 同 PASS；非 MMU 对照同 PASS。
- 代价：raw 44.8→98.25 MB（+119%，接近 GitHub 单文件 100 MB 上限），
  gz 9.51→10.07 MB（+5.9%），agent 初始内存 49.2→76.0 MB。
- **决策（用户 2026-12-04 确认）**：两个客户机都上软 MMU；发布前必须补
  Chromium TUI 首屏/响应验收与 98 MB 编译预算检查。

### R1-C（2026-12-04，已完成）

- `web/x64-alpine/web/page.js`、`worker.js` 增加 debug 开关：默认 `false`；
  `window.__C6OS_PAGE.debug === true` 或 `?debug=1`（含 `?debug`/`?debug=true`）
  恢复主机日志。默认不向 xterm 写 `[c6os]` 行、page/worker console 静默；
  `fail()` 仍写 `#err` 与 `console.error`。`index.html` 显式 `debug: false`。
- `check-shell-agent.mjs` 增加双向断言：默认 0 条主机行/console 行；
  `C6OS_PAGE_DEBUG=1` 时 boot 行与 `[c6os-page]` 恢复。Chromium 两种模式
  均 PASS，两个 Node smoke 无回归。

### R1-D（2026-12-04，已完成）

用户报告的 `top` 卡死/除零与 `ifconfig: ioctl 0x8912 failed: Not a tty`
已定位并修复，分三层：

1. **guest lifter（x64lang）**：`src/x64/lower/sse.c6` 的 PANDN 操作数
   顺序错误（应为 `~dst & src`，旧实现 `dst & ~src`），使 Zig compiler-rt
   的向量化 `memchr`/`strchr` 返回 16 字节向量的起点而非匹配字节；
   `top` 的 `parse_meminfo()` 因此把每行字段名截成空串、MemTotal=0，随后
   `display_process_list()` 除零 trap（`0x102c719`）。非 MMU 与 MMU 客户机
   同病，属 lifter 缺陷。
2. **guest runtime（x64lang `wasm/x64_runtime.c`）**：未知 ioctl 的参数被
   置 0（SIOCGIF* 丢失 ifreq 指针）；允许表缺 `ppoll(271)`、`mkdir(83)`、
   `utimensat(280)`。已补。
3. **页面适配器（本仓库）**：
   - 无 relay 时提供 AF_INET/SOCK_DGRAM 控制 socket，完整应答 x86-64
     `SIOCGIFCONF` 与 `SIOCGIFFLAGS/ADDR/DSTADDR/BRDADDR/NETMASK/MTU/METRIC/
     HWADDR/INDEX/TXQLEN/MAP`（唯一真实接口 `lo`），未知请求 -ENOTTY、
     缺接口 -ENODEV、connect/send/recv 保持 -ENOSYS。
   - `TIOCGWINSZ/TIOCSWINSZ` 从真实 host tty 取 rows/cols（内核固定 24×80
     会让交互 `top` 因 rows<5/cols<10 永远 sleep）；TCGETS 补 VINTR=^C、
     VEOF=^D，Ctrl-C 可退出。
   - 实现 `sysinfo(99)`（x86-64 112 字节结构，与 /proc 一致的 2 GiB /
     mem_unit=1 / uptime / loads / procs）与 `ppoll(271)`、`utimensat(280)`。
   - VFS fork 时复制父进程 cwd 行，修复 fork/exec 子进程相对路径解析。
   - 软 MMU 客户机另有窗口表缺陷：`src/x64/lift.c6` 的栈窗口只发
     `STACK_SIZE`，而 `@x64_addr` 窗口用 `STACK_SIZE + LF_STACK_PAD`，栈顶
     对齐 16 字节访问会 trap；正确修法是 lifter 侧映射 4 KiB pad（本次
     交付的客户机用等价的一常量 IR 修正生成）。
- 新增 `web/x64-alpine/tests/check-top-ifconfig-node.mjs`：ifconfig/
  ifconfig lo、top -b -n 1、交互 top + q / Ctrl-C、cwd 继承（wc/touch/
  mkdir），每个 case 子进程硬超时。修复后的软 MMU 客户机（9,308,932 B，
  sha `3b2cb3eb…`）全部 PASS；旧提交客户机按预期失败（证明测试有效）。
- 已知边界：`SIOCGIFCONF.ifc_buf` 是嵌套 guest 指针，x64 runtime 不翻译；
  适配器回写 `ifc_len=0`，ifconfig 回退 `/proc/net/dev`（同样只有 `lo`）。

### R1-A（2026-12-04，最终产物）

- **`web/x64-alpine/build/busybox-sh-uya.wasm`**：
  `/tmp/c6os-softmmu-fix/busybox-softmmu-fix-pad-async.wasm`，
  **9,308,932 B，sha256 `3b2cb3eb55b5aa2886323199fba09545dbd370ff623f4b112a83a994ba0934c8`**
  （PANDN + runtime + 栈 pad 修复；imports 仍为 `linux.syscall` + 7 个
  `env.__x64_host_*`）。
- 验证：`check-top-ifconfig-node`、`test-x4d`、`test-proc-tables`、
  shell-agent TUI smoke、pipe2、47-applet 全 PASS。

### R1-B（2026-12-04，最终产物）

- 首轮 98,253,325 B（`553e738c…`）与 98,324,120 B（`d6837b94…`）分别基于
  旧/新 `~/.local/bin/uya-agent`（该文件 17:59 被外部更新为 7,736,888 B）。
- **用户决定（2026-12-04）**：用当前 `~/.local/bin/uya-agent`
  （7,736,888 B，sha `32f45191…`）重建，不再坚持旧 ELF 的版本一致性。
  最终产物在 `/tmp/x64lang-pad`（PANDN + runtime + 栈 pad 源码修复）上
  重新 lift/link：`/tmp/c6os-softmmu-agent-live/uya-agent-mmu-live.wasm`
  **98,324,120 B，sha256
  `81034cf3dbbb276829ca245c68e697b74ba318d98b4bcbd341f61cae7054e7bf`**；
  gzip `-9 -n` **10,074,581 B，sha256
  `71d6e3a587aa962dfff89f6d287ea4a4e8add9e4db6b5208893dc41a44a1cc6f`**。
  lift 99 s（`functions=7875 instructions=814989 skipped=90`），link 36m15s
  （峰值 26.73 GiB），imports 恰为 1 条 `linux.syscall`；TUI smoke PASS。

## 验收

- `GUEST=<new> ARGV='["busybox","sh","-c","echo hi; ls /; exit"]'
  node tests/x4d/test-x4d.mjs`：`forkCount=1 execCount=1`，真实 `/` 列表，
  `exitCode=0`，无 trap。
- `node web/x64-alpine/tests/smoke-shell-agent-node.mjs`：PASS（真实 `ls /`、
  TUI 首屏、Ctrl-C 回 shell），客户机由软 MMU 构建。
- `node web/x64-alpine/tests/smoke-pipe2-node.mjs`：PASS（`echo hi | cat`）。
- `node web/x64-alpine/tests/check-full-applets-node.mjs`：PASS（48 applet，
  清单与 not-built-in 列表见 `docs/PROVENANCE.md`）。
- Chromium `node web/x64-alpine/tests/check-shell-agent.mjs`：PASS（若本机
  headless Chromium 可用）。
- 默认日志：smoke 输出的终端 transcript 不含 `[c6os]` 主机引导行，页面
  console 无 `[c6os-page]`/`[worker]`/`[x4d]` 行；`?debug=1` 下恢复。
- 起点资产哈希在 README 中更新为新产物。

## 风险

- 软 MMU 客户机可能在 fork/execve 或间接调用路径上 trap（旧构建曾 reason 4）。
  先修 lift/链接组合；若确实是深 lifter 缺陷，如实报告，不得用非 MMU 产物
  冒充。
- 适配器是“每进程一个 wasm 实例 + 全内存快照”，软 MMU 的页表随快照复制，
  但跨进程 COW 共享不生效；本次只要求页表/权限/COW 语义可用，不宣称进程
  间共享页。
- agent TUI 7.7 MiB ELF 的 lift/link 可能很慢或内存不足；失败时保留旧 agent
  并记录。
- `/tmp` 树为共享工作副本：只在独立 scratch 目录构建，不改动原树。
- 日志关闭会削弱现场诊断，debug 开关与错误路径必须保留。
### R4 基线与实施顺序（2026-12-04，P0 完成）

基线（/tmp/x64lang-pad，`tests/mmu_sw.sh` 207 ok/0 fail）：
- 每访问 p50/p95 ns：hot 8 页 8.68/9.43；cold 1024 页 8.11/9.53；
  wide 8 MiB/2048 页 17.89/19.73（L1 1024 组冲突，L2 命中 934,480）。
- 纯计算 floor 3.26 ns；内联 L1 命中 ≈1.1 ns；默认窗口路径 ≈2.0 ns。
- 启动：hello-mmu bootstrap 3092 帧 = 12.66 MB，线性内存 29.75→45.02 MB，
  `_start` 1.13 ms；fork 32 MiB 79.7 µs（零帧复制）；mprotect 32 MiB
  123.2 µs；COW 首次写 3223 ns/页。
- 默认非 MMU 产物 manifest：
  `/tmp/x64lang-perf-base/logs/default-artifacts.sha256`（99 个产物）；
  `tests/run.sh` 570 ok/1 skip/20 FAIL 为 decoder/diagnostic 层既有失败，
  不是本次六项引入。

结论：MMU 每访问成本已经很便宜（约 1–2 ns），**剩余大项是 L1 容量
（item 2）、内存/启动（item 1）、COW 失效范围（item 6）**，以及
mprotect/fork 的块级更新（item 4/5）；item 3 主要是健壮性与 item 1 的
前置。实施顺序：**2 → 1 → 6 → 5 → 4 → 3**（2/3/6 可并行，1 依赖 2+3，
4/5 同核顺序，3 最后合入）。

当前波次：
- Wave 1（并行，各自独立树 + patch）：item 2（4096 组 L1 + epoch）、
  item 3（2 幂窗口 + guard，仅 soft-MMU 窗口表）、item 6（COW 每页失效）。
- Wave 2：合并 Wave 1 后做 item 1（惰性/按需窗口 + per-pid plain 快路径）。
- Wave 3：item 4（huge pages）→ item 5（稀疏/dirty bitset）。
- 合并后重建 BusyBox/agent 软 MMU 产物并重跑页面全量验收。

#### Wave 1 结果

- **item 2（4096 组内联 L1 + epoch 标签 + O(1) flush）**：PASS。
  `tests/mmu_sw.sh` 236 ok/0 fail；wide 18.45→**14.83** ns/access，
  wide4096 20.89→15.84，hot 8.35→8.14（噪声内）；wide 的 `L2_hits`
  934,480→4,904；context switch 5.9→**0.4 µs**。默认非 MMU 产物
  `sha256sum -c` 102/102 OK，`tests/run.sh` 失败集与既有 20 项完全一致。
  注：计划中的 wide ~9–10 ns 未达到，原因是数据轴/访存本身受限（见
  `/tmp/x64lang-opt-2/NOTES.md` §3.4）；wasm globals 提升在 clang wasm32
  IR 下不可表达，未做。补丁：`/tmp/x64lang-opt-2/item2.patch`。

- **item 6（COW 每页/块失效，替代全 pid flush）**：PASS（目标部分达成）。
  `tests/mmu_sw.sh` 274 ok/0 fail；fork-1pg 16.41→**13.09 µs**，
  fork-32MiB 82.5→**75.9 µs**；COW+2-reads 4989→4530 ns，page walk
  192→66、block hits 0→126。COW 首次写 ns/page 仍 ~3.7 µs（alloc+copy 主导，
  未达 700–1200 ns 目标；需 `-Oz`→`-O2` 链接与零成本 frame 分配，属
  item 4/5 的范围）。默认产物 102/102 OK，run.sh 失败集一致。补丁：
  `/tmp/x64lang-opt-6/item6.patch`。

- **item 3（2 幂软 MMU 窗口 + 窗口内 guard 页）**：PASS。
  `tests/mmu_sw.sh` 253 ok/0 fail（12 build checks）；越界 trap 覆盖
  image/heap/rt/mmap（`0x04400000`/`0x06010000`/`0x7fffff811010`/
  `0x05fff000`），mmap bump 越界返回 -ENOMEM；per-access 基线噪声内；
  默认产物 102/102 OK，`tests/run.sh` 失败集一致。注意：image 窗口放大是
  inert 元数据，item 1 需要从 `data` base 计算 offset（first-match-wins）；
  soft-MMU mmap 容量减少一个 guard 页（已在 NOTES 记录）。补丁：
  `/tmp/x64lang-opt-3/item3-vs-pad.patch`。

## 安全边界 / threat model（2026-12-04）

用户指出“MMU 是嵌进 app 里的，很容易破”——这个判断基本正确，需要把边界说清：

- **软 MMU 是进程内故障/保护模型，不是安全边界。** 它和 guest 代码编译进同一个
  wasm 模块，宿主无法验证页表内容；恶意或被替换的模块可以不带 MMU、或在
  lifter/syscall 路径上找漏洞绕过保护。页面的信任锚是预构建 wasm 产物与
  GitHub Pages 的交付链，不是运行时。
- **真正的边界是 wasm 实例 + 宿主适配器。** `web/adapter.mjs` 每个进程一个
  `WebAssembly.Instance`：线性内存不共享，guest 只能通过 imports 与宿主交互；
  syscall 指针按线性内存偏移校验并经 kernel scratch 拷贝，坏指针返回
  `-EFAULT`。一个 guest 不能读写另一个实例或宿主 JS 堆。
- **guest 不能直接寻址 MMU 私有状态。** 页表/TLB/帧表/arena 在 runtime-owned
  线性内存中，不映射进 guest VA；soft-MMU lift 把 `@x64_addr`/`@x64_store_addr`
  重写成 `x64_mmu_read/write`，guest 的一切实存都经过页表翻译；guest VA 只会
  映射到分配给它自己的帧，不能“指向”页表所在线性地址。也就是说，它能破坏
  自己的映射（通过合法 mmap/mprotect），但不能伪造一个指向页表的线性指针。
- **软 MMU 真正保证的**：mprotect/RELRO/guard 页语义、PROT_NONE/只读 fault、
  COW 记账、以及“bug 触发确定性 fault”而不是静默越界。它不保证抵抗恶意
  guest 的自修改，也不是进程隔离。
- **要更强隔离**：硬件 MMU 后端（native ARM64/RISC-V/x86-64），或维持
  host-owned 安全状态（当前 c6os adapter 模型）；S3 无 MMU，软件 MMU 只能
  做容错。可加固项：为 runtime 私有线性地址加“不可映射”断言/测试、host 侧
  继续校验所有 syscall 指针、评估把 MMU 移到 host（代价是内联快路径）。

### MMU 放在哪里：guest 内 / 宿主 / 内核

“把 MMU 放内核、通过 syscall/import 调用”在技术上可行，但要和性能、浏览器能力
一起权衡：

1. **guest 内（当前实现）**：页表/TLB/arena 在模块线性内存，lift 出的
   load/store 直接内联查 TLB。L1 命中实测 ≈1.1 ns/access，是唯一能保住
   “50x native 里 MMU 只占 1–3 ns”的方案。代价是宿主无法验证页表，不是
   安全边界（见上一节）。
2. **宿主/内核集中，每次访问一个 import/syscall**：X2b 实测 call-based 检查
   约 +8.6 ns/access（2.4x）；跨 wasm↔JS/内核边界每次访问还要参数校验与拷贝，
   实际会到几十 ns/access（1e6 次 = 几十 ms）。它能把页表放在 guest 不可写的
   地方，但基本放弃内联快路径，只适合“慢但可信”的模式。
3. **混合：宿主拥有页表，guest 内只缓存翻译**：快路径查 guest 内 TLB，miss
   才调宿主 import；宿主在 miss 时校验并回填。这样 TLB 伪造只能影响本实例
   自己的内存（跨进程仍是 per-instance 隔离），但宿主仍拥有最终授权。代价是
   miss 路径跨边界，冷工作集会明显变慢。
4. **独立 wasm memory（multi-memory）**：把页表放进 guest 不能寻址的第二块
   memory，内联检查仍在，速度接近方案 1 且宿主可写；但 wasm multi-memory
   在浏览器/Node 的可用性还不统一，页面不能依赖。
5. **native 硬件 MMU 后端**：ARM64/RISC-V/x86-64 上直接映射 guest 窗口、用硬件
   fault，才是真正的隔离；wasm/S3 没有这一层。

结论：浏览器页面继续用 guest 内软 MMU 作为**性能与故障语义层**；隔离边界靠
每进程一个 wasm 实例 + 宿主 adapter。若将来要求“宿主拥有页表”，优先评估方案 3
（TLB-miss-only import）或方案 4（multi-memory 可用后），而不是每次访问 syscall。

#### Wave 1 合并结果（2026-12-04）

- `merged.patch`（11 文件，2385 行，无二进制/构建产物）：应用到 pristine
  `/tmp/x64lang-pad` 干净，并逐字节复现合并树。
- 门禁：`tests/mmu_sw.sh` **363 ok / 0 fail / 14 build checks**（base 207 +
  item2 236 + item3 253 + item6 274 的并集，floor 350）；默认非 MMU 产物
  `sha256sum -c` **102/102**；`tests/run.sh` 570 ok/1 skip/20 FAIL，失败集与
  基线逐行一致。
- 合并后基准（p50/p95）：hot 8.02/8.42 ns；wide ~15 ns；mprotect 32 MiB
  112.6/148.5 µs；fork 1 页 10.52 µs、32 MiB 71.2/118.0 µs；context switch
  0.4/1.8 µs；COW 首次写仍 ~3.2–3.9 µs/页（alloc+zero+`-Oz` 拷贝主导）。
- 已知遗留（NOTES-MERGED）：COW 拷贝下限需要 `-O2` 链接/免清零分配；epoch
  回绕时 page 0 的潜在别名；`--native --soft-mmu` 仍 trap reason 3；
  `fork_copy_level` OOM 路径父进程保持 COW-armed。item 1 的前置条件见
  NOTES-MERGED §6。

#### MMU 私有状态不可达测试结果（2026-12-04）

- 结论：**claim 成立，未发现别名/逃逸**。测试在 wasm32 soft-MMU 路径上：
  - 用内容特征定位 MMU 自身线性地址（inline TLB tag=vpn+1、8192B 数组间隔、
    pfn<<12 PTE、frame table u32[]、arena = `x64_mmu_bytes_used()`）：
    arena `0x1c53f90`、TLB tags/entries `0x1c405d0/0x1c425d0`、
    `0x1c3b590/0x1c3d590`、frame table `0x1e6b000`、leaf PT `0x1c66108` 等。
  - 6 阶段矩阵（pristine / guest mmap / mprotect / fork 父子 / COW 写）：
    对每个状态字 `translate` 失败、`load/store` 在“该 guest VA”上
    `MMU_FAULT_UNMAPPED`、`probe_range` 为否。
  - `[0, brk)` 的 **10,886 页别名扫描**：0 个 identity mapping、0 个映射到
    state page；`[stateLo, brk)` 的 3,660 页没有任何一页被映射成 guest VA。
  - guest 侧真实 lifted load/store 访问 4 个 runtime 地址：trap
    `exit 134 / bad guest address 0x…`；映射该 VA 后只看到 0/自己的数据；
    guest `mprotect(A)` 返回 -ENOMEM/-EINVAL 且不建立映射；guest `mmap` hint
    落在 MMU 状态区会被忽略；image 窗口被证明是**拷贝**（fixture 写 image
    不改变模块 `.data` 哨兵）。
- 门禁：`mmu_sw.sh` **MMU-HOST 708 ok / 0 fail**（+501），默认产物 102/102，
  `run.sh` 失败集逐字节一致。补丁：`/tmp/x64lang-boundary/boundary.patch`
  （仅测试；fixture modes 20–23 与合并树冲突，最终集成需重编号）。
- 边界：host adapter 本身是受信的（`map_backed`/`poke` 接受宿主指针）；
  若把 `x64_mmu_*` 导出给 guest 代码，模型即失效；识别依赖 MMU 内部编码，
  编码变化会显式失败；仅覆盖 wasm32 soft-MMU、pid 0 的页粒度扫描。

#### Wave 2 item 1 结果（2026-12-04）

- PASS。`item1.patch`（5 文件，+792/−33，应用到 merged 树干净并逐字节复现）：
  - 需求页用 `X64_PTE_DEMAND` marker PTE，`mmu_resolve` 首次触达时分配一帧
    （image 为连续 run）；bootstrap 不再预映射/拷贝。
  - per-pid plain 快路径 `g_plain[pid]` + `plain_refresh/note/publish`：
    inline 探针在 L1 miss 时一次 range compare 直接 `run + (addr-base)`；
    mprotect/munmap/fork/mmap-with-prot 会 retire，恢复 RWX 重新 arm。
- 数据：bootstrap frames **3092 → 0**；hello 运行后 **3092 → 3**
  （12.66 MB → 12.3 KB），初始线性内存 **45.15 → 31.98 MB（−13.1 MB）**，
  `_start` **1.13 → 0.99 ms**。per-access hot/cold/wide 在噪声内
  （8.20→8.33 / 8.01→8.23 / 14.00→14.08 ns），mprotect/fork/COW 计数一致。
- 门禁：`mmu_sw.sh` **428 ok / 0 fail**（363 baseline 全保留），默认产物
  **102/102**，`run.sh` 570/1 skip/失败集一致。
- 遗留：image 仍整体 materialize 连续 run（大 .bss 同前）；`dem_run` 的
  backing 拷贝目前是 zeroinitializer（真实字节由 loader 写入），跳过需
  lifter/runtime 标志；部分失败（OOM）会泄漏未安装的 run 帧；
  `x64_mmu_translate` 对 demand 页故意报 “no translation”；4096 L1 下
  16 MiB 以内 image 常驻 L1，plain 块主要在冷触达/flush 后生效，收益主要在
  frames/memory/startup。

#### Wave 3 item 4 / item 5 结果（2026-12-04，PARTIAL）

- **item 4（huge 2 MiB chunk entry）**：功能与门禁 PASS。
  `X64_PTE_HUGE` chunk entry + `chunk_lookup/demote`、huge-aware
  `mmu_resolve`（split-on-write 只复制 1 页）、range 引擎整块 mprotect/unmap、
  huge-aware fork（帧 refcount 精确）。数据：32 MiB map 的 pool tables
  19→3；mprotect 32 MiB **121.4/123.7 → 9.0/20.2 µs**；fork 32 MiB
  **74.0/84.6 → 14.4/15.9 µs**；hot/cold/wide 不变。
- **item 5（per-leaf present/writable/COW bitsets，192 B/leaf）**：
  功能与门禁 PASS，但性能部分未达：fork 84.1→**76.5 µs（−9%）**；
  mprotect **120.4→148.1 µs（+23%，回归）**，原因是 writable/cow 位图维护
  在 PTE 引擎上约 55 µs/512 blocks（stub 掉后 91–96 µs）；item 5 的
  fork 20–30 µs 目标未达（固定 fork 成本 ~12.9 µs 未动）。
- 门禁（两项各自）：`mmu_sw.sh` 442→**499 ok/0 fail**（floor 480），默认
  产物 **102/102**，`run.sh` 570 ok/1 skip/失败集一致。补丁：
  `/tmp/x64lang-opt-45/items4-5.patch`。
- 遗留（如实记录）：item 5 的 PTE 模式 mprotect 回归、fork 目标未达；
  huge-aware `mmu_compact_range` 在帧已连续时仍不必要地 demote；
  `set_huge_enabled(0)` 只影响新 map。

#### 最终合并（六项 + boundary，2026-12-04）

- `/tmp/x64lang-final/x64lang` + `final-vs-pad.patch`（15 文件，相对
  `/tmp/x64lang-pad`；应用到 pristine pad → build RC=0 → 门禁全绿）。
- 门禁：`tests/mmu_sw.sh` **1104 ok / 0 fail**（Wave1 363 + item1 65 +
  items4/5 136 + boundary ~500 + 交互回归）；默认非 MMU 产物 **102/102**；
  `tests/run.sh` 570 ok/1 skip、失败集逐字节一致。
- 合并中发现并修复 3 个交互 bug（marker 分支遮挡 bitset fork 导致子进程
  stale bitset；部分覆盖 word 的 frame-0 破坏/`-1`；`DEMAND` 与 64 KiB
  summary 冲突），均有 `== merge:` 断言覆盖。
- 遗留（NOTES-FINAL §7）：item 4 fork/mprotect 目标、item 5 page-granular
  mprotect（+36%）与 fork（71–89 µs）、COW 3.5–4 µs/page、plain 路径命中率、
  native pool 路径（既有）。均为已记录的诚实缺口，不是门禁失败。

#### 最终产物（最终树重建，2026-12-05）

- **BusyBox**：`/tmp/c6os-final-guest/busybox-final.wasm`
  **10,586,959 B，sha256
  `9dcaf0927640a8cc58c29f7e6bf5cd6b0bad401bfdd5e5b67e4c8c33e87bbe53`**；
  lift `--lift-all --soft-mmu`（7 s，1184 函数）→ 链接 230 s → asyncify
  257 s；8 个 imports；页面测试 a–f（top/ifconfig、x4d、proc-tables、
  shell+TUI、pipe2、47-applet）全 PASS；初始 guest memory 35,520,512 B。
- **agent TUI**：最终树重建 raw **115,719,512 B，sha256
  `6bae96fadacfe6066fcb15e5a4cf6e05a10e2b30f65fc0bef997a742522d88ab`**，
  gzip `-9 -n` **11,267,624 B，sha256
  `1f63000199096873dfea1bf0211a69b24b009b169f10df3824d121391c783f43`**；
  lift 104 s（7875 函数）→ 链接 3043 s（峰值 28.48 GiB）；1 条
  `linux.syscall` import、35 个 `x64_mmu_*` 导出；TUI/capability/top-ifconfig/
  pipe2 全 PASS；agent 初始内存 64,552,960 B。
- **发布决策**：raw agent 115.7 MB 超过 GitHub 100 MiB 单文件限制，因此
  **agent gz-only**：仓库/部署不包含 raw agent，`index.html` 设
  `agentUrl: null`，Worker 仅从 `.gz` 解压（`DecompressionStream`，无 raw
  回退）；`build-x64-alpine.mjs` / `pages.yml` 的必填清单改为只校验 gz，
  并按 raw 的 size+sha256 校验解压结果。

- 仓库内补丁：`tools/x64lang/soft-mmu-perf.patch`（322414 B，sha256
  `e2b1d2ba…f1b07d0d`，15 文件/110 hunks，`patch -p3` 应用到
  `/tmp/x64lang-pad` 逐字节复现最终树）+ `tools/x64lang/soft-mmu-perf-notes.md`
  （详细设计/基准/遗留）。应用与重建说明见 `tools/x64lang/README.md`。

## 2026-12-05 页面功能补齐（进行中）

用户在真机验收后追加的缺口与当前处理：

### 1. top 长时间运行 OOM（已定位，修复中）

- 现象：交互 `top` 约 19 次刷新（~20 s）后 `top: out of memory`。
- 根因（`/tmp/top-oom-debug/summary.txt`）：guest runtime 的匿名 mmap VA
  窗口固定 16 MiB，`sys_mmap` 只 bump、`sys_munmap` 只接受整段映射、无
  `mremap(25)`、freed VA 不回收；top 每刷新 mmap +217 页/+7 次调用
  （≈868 KB）且 0 munmap，18 屏后窗口用到 16,760,832 B（99.9%）。native
  对照 `top -b -n 10` 是 85 mmap / 86 munmap / 41 mremap；`sort`/`grep`
  也 OOM。非 MMU 构建同样复现（VA 记账问题，不是软 MMU 帧泄漏）。
- 修复方向（sub-34）：实现 `mremap`（MAYMOVE grow/shrink + 拷贝 + 回收）、
  区间 `munmap`（trim/split）、freed-VA first-fit 复用，重建 guest 后跑
  `top -b -n 100`、交互 top 150 次刷新、`sort`/`grep` 与页面回归。

### 2. 网络（DNS 已修好；剩余缺口单列）

- relay 正常：页面内 WS 升级成功，guest `nc 1.1.1.1 80` 返回真实
  `HTTP/1.1 301`。
- **DNS 已通**（2026-12-05）：镜像有 `/etc/resolv.conf`（`nameserver
  127.0.0.1`），net worker 用 relay 的 **DNS-over-TCP**（失败回退 DoH）应答
  UDP/53（sub-33；`check-dns-tcp-node.mjs` 114 断言 PASS）。最后一环不在
  传输、而在 guest 运行时：musl 的 `__res_msend_rc` 用 `sendmsg(46)`/
  `recvmsg(47)` 收发，而这个 lift 的 dispatch 只转发 44/45，46/47 直接
  `-ENOSYS`。现在运行时在软 MMU 里做 msghdr/iovec 的 gather/scatter，再折成
  `sendto(44)`/`recvfrom(45)` 重入，所以 adapter 与 `abi/wasm-linux` 的 ABI
  **不变**（`lx_reject_nr()` 仍拒绝 46/47，那层拿不到 guest 指针的翻译）。
  详见 `docs/x64lang-sendmsg-recvmsg-dns.md`。实测 `ping -c 1 qq.com` →
  `PING qq.com (1.2.3.4)` + 一条真实 reply 行 +
  `1 packets transmitted, 1 packets received` + 退出码 0；SERVFAIL / 静默
  relay / 无 relay 仍是 ≤ 6 s 的诚实 `bad address`（EAI_AGAIN）。
- `wget` HTTPS 需要的 `socketpair(2)` **已落地**（2026-12-05，见下面
  §2.1）。仍缺：`nslookup: bind: ENOSYS`。shell 重定向需要的
  `fcntl(F_DUPFD)` 已补。
- 与 ping 相关但**独立于 DNS** 的两个既有缺口（都记在
  `docs/c6os-wasm-ping-raw-socket.md`「仍然缺的」）：
  - `setitimer(38)`/`alarm(37)` 没有转发给 adapter，`ping -c N>1` 的第 2..N
    个探测发不出去，只能看到一条真实 reply + `recvfrom` EAGAIN 循环；
  - SIGINT 打在卡在 `recvfrom` 的 ping 子进程上时曾
    `x64lang: guest trap at 0x000000000104cd38 reason 6 (misaligned SSE
    memory operand)`（shell 仍能恢复）——**已修并落地**。根因是
    `rt_sigframe` 的 `%rsp` 奇偶性：运行时 `x64_sig_call_handler()` 用
    `frame = (rsp - X64_SF_SIZE) & ~(u64)15` 建帧，把 handler 入口做成
    `%rsp%16==0`，而 x86-64 ABI（以及真实 Linux 内核）要求 8，于是
    BusyBox ping 的 SIGINT handler 在 `vfprintf` 第一条 SSE spill 上 fault。
    一行修法 `frame = ((rsp - X64_SF_SIZE) & ~(u64)15) - 8` 现在在
    `tools/x64lang/patches/sigframe-rsp-parity.patch`，页面 guest 重建为
    sha256 `3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`
    （11,060,056 B）：`^C` 打印真实统计、`PRC=0`、无 trap。
- 修复方向（已完成的部分不再列）：adapter 的 `bind`/`getsockname`/
  `fcntl(F_DUPFD)` 已补；HTTPS wget 的 `socketpair(2)` 已落地（§2.1）；剩下的
  只有 `nslookup` 需要的 `bind`，以及浏览器页面不能 `listen`/`accept`。
- uya-agent 自身的 TLS 在进程内完成，不依赖 `socketpair`。

#### 2.1 socketpair(2)（2026-12-05 落地）

- 症状：`wget http://…` 被 301 重定向到 `https://…` 时直接死掉，报
  `wget: socketpair: Function not implemented`。BusyBox 1.38 这个构建是
  `FEATURE_WGET_HTTPS` + `BB_MMU`，`spawn_ssl_client()` 只做
  `socketpair(AF_UNIX, SOCK_STREAM, 0, sp)` + `xfork()`，TLS 协处理器是
  **同一个二进制里的子进程**（`tls_run_copy_loop`），没有外部
  `openssl`/`ssl_client` 可执行文件可 exec。
- 两道门都是真的：`wasm/x64_runtime.c` 的 `X64_LINUX_ABI` 分支没有
  `X64_NR_SOCKETPAIR`，53 落到 `default: return X64_ENOSYS`；adapter 的
  `dispatch` 也没有 `case 53`，而 kernel 的 `abi/wasm-linux/wasm_syscall.c6`
  对 53 一律 `-ENOSYS`。
- 设计（**不**在 wasm kernel 里加 AF_UNIX）：运行时补
  `sys_socketpair()`，用与 `getsockname` 相同的出参翻译把 guest 的
  `int sv[2]` 指针换成 host 偏移，再 `__x64_linux_syscall(53, …)` 转给
  adapter；adapter 在**宿主侧**造 pair（`_allocHostFd()`，绝不
  `kernelCall(53,…)`）。kernel 一行没动，ABI 里 53 仍然记为 missing 是对的。
- pair 语义：`q[e]` 是 end `e` 可读的字节队列（cap 1 MiB），`refs[e]` 是
  end `e` 上打开的 fd 数；对端把最后一个 fd 关掉时读端出 EOF(`0`)、写端出
  `-EPIPE`。两个 fd 号来自页面共享的 fd 池（`FD_MAX=256`），`fork` 复制
  fd 表时连同 `refs` 一起加一，`dup`/`dup2` 也是加引用，最后一个引用消失才
  归还号码。`poll` 把这些行从交给 kernel 的数组里改写成 fd `-1`，由 adapter
  自己答 `POLLIN`/`POLLOUT`/`POLLHUP`。
- 阻塞语义：BusyBox 的 copier 把 `EAGAIN` 当致命错误，所以 pair 读必须
  **等**：adapter 在 `PAIR_BLOCK_MS = 120000` 的墙钟上限内轮流步进其它可运行
  guest 进程（`stepped` 计数），超时答 `-EAGAIN`，`^C`/`SIGALRM` 走
  `-EINTR`；两个进程互相等待时内层返回 `'nested'`，外层答 `-EAGAIN`，避免
  相互递归。
- 顺带修的洞：镜像没有 `/dev/urandom`，`tls_get_random()` 直接 ENOENT，
  握手在同一处再死一次。现在 devfs 有 `/dev/urandom`
  （`web/x64-alpine/web/image-extra.mjs`），读用宿主 WebCrypto
  （`crypto.getRandomValues`）填字节，没有 WebCrypto 就诚实答 `-EIO`，不拿
  假随机数糊过去。
- 验收：新的 `web/x64-alpine/tests/check-wget-tls-node.mjs` 用真 guest +
  真 relay + 真 TLS 1.2 服务器跑 `wget -O - http://…/body.txt`（301 到
  https），断言没有 `Function not implemented`、无 trap、退出码 0、body
  正确、`syscalls.socketpair > 0`、服务器侧 `TLSv1.2` 握手成功，并检查
  pair 计数器（created/ends/closed/blocked/stepped/bytes，`epipes`/
  `timeouts`/`interrupted` 为 0，跑完 `openPairs=0`）；另有 60 条 adapter
  侧 pair 契约断言（双向字节、F_SETFL 非阻塞 EAGAIN、dup/dup2 别名、
  poll 就绪与 revents、EOF/EPIPE/POLLHUP、EAFNOSUPPORT/EINVAL/EFAULT、
  `SOCK_NONBLOCK|SOCK_CLOEXEC` 掩码、`SOCK_DGRAM` 被拒）。已注册进
  `tools/ci/run-node-suites.mjs`（id `wget-tls`），13/13 套件全绿。
- 产物：运行时 `wasm/x64_runtime.c` `7e0859b3…` + `socketpair.patch` =
  `528d323f…`（234,086 B）；guest 重建为
  `e2edd99ddf121b1d343114ab8bfc84fd28ff36c954cc4167f7a3cbae6d6a9f54`
  （11,346,777 B），kernel `c6os.wasm` 未变。

### 3. shell 功能（进行中）

- tab 补全 / 上箭头历史：当前 BusyBox 配置
  `FEATURE_EDITING`/`FEATURE_TAB_COMPLETION`/`ASH_BASH_COMPAT` 全关；
  sub-29 打开 `FEATURE_EDITING`、`FEATURE_EDITING_HISTORY=64`、
  `FEATURE_TAB_COMPLETION`、`ASH_BASH_COMPAT` 重建，验收
  `ech<Tab>`→`echo`、`echo one`+上箭头+Enter 重跑、路径补全。
- `curl`：x64 镜像没有 `/usr/bin/curl`；sub-28 用 VFS 合成文件加入
  legacy `web/alpine/image/usr/bin/curl`（wget 兼容 POSIX-sh 子集），并在
  `/etc/profile` 提供 `curl()` 函数（x4d 不支持 shebang 脚本 execve），
  adapter envp 加 `ENV=/etc/profile`。

### 4. uya-agent 参数/env（进行中）

- 当前 agent 是编译期 argv（`X64_LINUX_ABI_ARGV`）+ `envc=0`，所以
  `uya-agent --base-url …` / `UYA_AGENT_BASE_URL=…` 无效。
- sub-30：BusyBox builtin 把 `argv`/`environ` 通过 module-run syscall 传出，
  adapter 拷贝字符串并作为 agent 实例的 argv/env；x64lang 增加
  `X64_HOST_ARGV` 变体（4 个 `env.__x64_host_arg*` import），重建 agent。

### 5. TTY 行列（进行中）

- 页面硬编码 `100x30`，大屏只用一小块；guest 的 `TIOCGWINSZ` 也来自 SAB
  的 COLS/ROWS。
- sub-31：按 `#term` 容器 + xterm cell size 自动 fit（clamp 20–300 /
  5–120），字体加载/窗口 resize 时重算，fit 在 Worker 启动前完成，保留
  `__C6OS.resize` 手动覆盖；Chromium 1600×900 断言 cols≥120/rows≥30，
  640×480 回退，回归现有测试。

### 6. Docker 镜像 → 压缩固件 + 页面手动上传

- sub-32 已完成：`tools/x64-docker-image.mjs`（任意 x64 Docker ref/URL →
  docker pull/export → `manifest+blob` → 单文件 `.c6img.gz`）；
  `web/x64-alpine/web/image-firmware.mjs` 共享解析；29 项测试通过；
  `alpine:3.22` 产物 3,759,689 B sha `99408b2a…`，真实 `ImageFs` 527 nodes；
  离线 `docker import → --no-pull` 通过。当前 rootless dockerd 的
  slirp 代理使 `127.0.0.1:2334` 不可达（`10.0.2.2:2334` 可用），在线 pull
  需修正 daemon `HTTPS_PROXY`；工具侧无需改动。
- 待做：页面 HUD 增加文件选择，上传后解析固件并用它启动 guest（Worker
  image override），加 Chromium/Node 上传测试。

### 2026-12-05 进展快照（供合并/验收）

已完成并有独立证据：

- **TTY 自适应**（sub-31）：`check-tty-fit.mjs` PASS；1600×900 → 187×53，
  SAB/guest 一致；manual 80×24；640×480 → 73×27；clamp 20×5；
  回归 `check-top-ifconfig`/`smoke-shell-agent`/`mmu-capability`/Chromium
  全 PASS。`web/image-extra.mjs` 已加入 dist 构建。
- **BusyBox tab/历史**（sub-29）：`/tmp/busybox-feat/busybox-feat.wasm`
  sha256 `caa08c3c36b35597a1a67c8eca6edb24b5f939c71f0cc5058bfbd6b280d9c94b`
  （+4.36%）；`tabtest-final.log`：TAB/history/line-edit PASS；x4d、
  proc-tables、top/ifconfig、shell-agent TUI、pipe2、48-applet 回归全 PASS。
  fancy prompt 按设计关闭。
- **DNS-over-TCP**（sub-33）：`check-dns-tcp-node.mjs` **114 assertions
  PASS**，加载源 + x64/alpine 两个 bundle；覆盖 TCP 优先、DoH 回退、
  SERVFAIL、禁用、超时、ID 不匹配、无 relay、host:port、非 A/AAAA。
- **`/proc/cpuinfo`**（页面 procfs）：`web/x64-alpine/web/procfs.mjs` 新增
  `/proc/cpuinfo`（同时加入 `ROOT_FILES`，`/proc` 目录里是 `d_type=8`）。
  内容取自 x64lang 的**固定虚拟 CPU 模型**（`src/x64/lower/m1.c6` 的
  `cpuid_value`，`docs/semantics.md` §2.10），不是宿主探测：厂商
  `GenuineIntel`、最大基本叶 1、最大扩展叶 `0x80000001`、叶 1
  `EAX=0x000006f0`（family 6 / model 0xf / stepping 0）、`EDX=0x07008005`
  （`FPU|DE|CMOV|FXSR|SSE|SSE2`）、叶 7 全 0、扩展 `EDX=0x20000800`
  （`SYSCALL|LM`）。单处理器，`flags` 恰好是
  `fpu de cmov fxsr sse sse2 syscall lm`；`TSC`/`MSR`/`CX8`/`APIC`/`CLFSH`/
  `MMX`/`HTT` 与 `SSE3`/`SSSE3`/`SSE4`/`AVX`/`AVX2`/`FMA`/`FSGSBASE` 不声明
  （声明了库代码就会走进提升器解码不了的路径）。`cpu MHz` 不输出（模型没有
  时钟）、`bogomips` 固定 `0.00`（"未测量"，不是频率）、`microcode` 不输出
  （MSR 位为 0）、`cache_alignment` 不输出（叶 1 `EBX[15:8]`=0 且 `CLFSH`=0）、
  `address sizes` 不输出（叶 `0x80000008` 超出最大扩展叶，答 0）、`bugs` 为空。
  文件 `0444`，任何进程可读。校验：`tests/test-procfs.mjs`（字节级全文 +
  每个 flag 与模型 CPUID 位双向断言 + `TSC`/向量/`FSGSBASE` deny-list）、
  `tests/check-cpuinfo-node.mjs`（页面栈 guest：`cat /proc/cpuinfo` 字节相同、
  `head -n 3`、`grep -c '^processor'`=1、`grep -q sse2` 成功、`grep -q avx`/
  `grep -q tsc` 退出码 1）。注：`busybox-sh-uya.wasm` 没有编译 `nproc`
  applet，nproc 规则用 `grep -c '^processor'` 覆盖；busybox `head` 不支持
  GNU 的 `-3` 简写，用 `-n 3`。
- **resolv.conf/curl/profile**（sub-28）：`check-shell-netfs-node.mjs` PASS；
  `/etc/resolv.conf`=nameserver 127.0.0.1、`/usr/bin/curl` 可执行、
  `/etc/profile.d/c6os-curl.sh` 提供 `curl()`；同时实现 shebang 脚本 exec
  与 `fcntl(F_DUPFD)`。stock `/etc/profile` 的 `$(hostname)`/`$(id -u)`
  会卡住 guest（既有），故 ENV 指向 profile.d。
- **Docker 固件**（sub-32）：`tools/x64-docker-image.mjs` +
  `web/x64-alpine/web/image-firmware.mjs`；29 tests；`alpine:3.22` →
  3,759,689 B `.c6img.gz` sha `99408b2a…`，真实 ImageFs 527 nodes；
  离线 docker import → `--no-pull` PASS。当前 rootless dockerd slirp 代理
  使 `127.0.0.1:2334` 不可达（`10.0.2.2:2334` 可用），在线 pull 需修
  daemon `HTTPS_PROXY`。

进行中/待办：

- **top OOM 修复**（sub-34）：当前 `/tmp/oom-fix/busybox-oomfix.wasm`
  （sha `6cb1dfae…`）仍未修好——`top -b -n 100` 仍 18 屏 OOM；
  `unmaps 1980` 说明区间 munmap 生效，但 freed-VA 未被 first-fit 复用
  （`maps` 仍 4092、窗口仍耗尽）；需 VA 回收后再复验。
- **uya-agent argv/env**（sub-30）：host-argv runtime 变体 + BusyBox
  builtin 传 argv/environ + adapter 转发；agent host-argv 链接进行中。
- **页面固件上传**（sub-35）：HUD 文件选择 + image-firmware 解析 + Worker
  image override + Node/Chromium 测试。
- **bind/getsockname**（nslookup）仍未实现；HTTPS wget 的 socketpair/
  辅助进程需如实记录为限制。
