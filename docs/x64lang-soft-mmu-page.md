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

## 资产与现有构建配方（侦察结论）

当前提交的客户机（非 MMU）：

- `web/x64-alpine/build/busybox-sh-uya.wasm` 4,898,638 B sha `273b225b…`
- `web/x64-alpine/build/uya-agent-tui.wasm` 44,805,228 B sha `e6af2920…`
  （+ `.gz` 9,509,176 B）

BusyBox 客户机的完整配方记录在 `/tmp/tools-parity-bb/REPORT.md`：
BusyBox 1.38.0 x86_64-musl（zig cc）→ `fix-start-sym.py` → 
`/tmp/x64lang-x4d-w2c/build/x64lang --lift-all` → clang wasm32 `-Oz` 链接
（`-DX64_LINUX_ABI=1 -DX64_ENABLE_FORK=1`，运行时
`/tmp/x64lang-x4d-w2c/wasm/x64_runtime.c`）→ `wasm-opt -O2 --asyncify`
（只 asyncify `env.__x64_host_fork`）。软 MMU 只需在 lift 加 `--soft-mmu`、
链接加 `-DX64_SOFT_MMU=1` 与 `wasm/x64_mmu.c`。

x64lang 侧源码树：

- `/tmp/x64lang-x4d-w2c`：当前 47-applet 客户机所用树（含
  `--soft-mmu`、`wasm/x64_mmu.c`，运行时含 `X64_SOFT_MMU && X64_ENABLE_FORK`
  每 pid 槽位支持）。
- `src/x64/lift/dispatch.c6` 在软 MMU 模式入口调用 `x64_mmu_bootstrap()`；
  `wasm/x64_mmu.c` 的 `mmu_bootstrap()` 把 image/stack/heap/mmap 窗口映射成
  页帧。宿主不需要额外初始化。
- 历史证据：`/tmp/c6os-x4d/build/busybox-sh-mmu-all2.wasm`（3.19 MB，05:18）
  在旧 c6os 内核上能跑 `echo hi`，随后在 `ls` 的间接控制流上报 reason 4；
  之后客户机转为非 MMU 并在更晚的 lifter 修复后通过。该失败是**旧内核/旧
  lift 组合**，不是软 MMU 的必然失败；本次用当前树重建并复测。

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

范围：`docs/x64lang-software-mmu-cost.md` 的 “Optimization paths, in priority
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
- `tests/mmu_sw.sh` 全 PASS（当前 207 ok）且新增用例覆盖该项。
- 基准：hot 8 pages / cold 1024 pages / wide 8 MiB / mprotect，p50/p95
  ns/access；与 W2c 基线对比，不达标要如实报告。
- 默认（非 soft-mmu）构建的 lifted IR / wasm 与基线逐字节一致。
- wasm 体积预算与页面客户机体积/内存记录。
- 合并后重建 `web/x64-alpine/build/busybox-sh-uya.wasm`（必要时 agent），
  重跑页面全量验收（x4d/proc-tables/top-ifconfig/smoke/Chromium）。

## 进展记录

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
- `node web/x64-alpine/tests/check-full-applets-node.mjs`：PASS（47 applet）。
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
