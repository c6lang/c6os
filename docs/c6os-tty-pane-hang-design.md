# /tty 面板卡死：标签出来但 pane 内 shell 不响应

## 症状（用户报告，2026-12-09）

页面内 uya-agent TUI 输入 `/tty` 后标签条出现 `main [tty-1 ● ×]`，
但面板空白：无 BusyBox 横幅、无 `# ` 提示符，键入无回显，用户视角为卡死。

与上一缺陷（多次通讯后卡死，已修复并上线 `b062c602`/`a2249e4d`，
live adapter hash 已核一致）不是同一症状：那是运行中途累积触顶，
本症状是开 pane 当下子进程/泵送链路未跑通。此前 §6 门禁只断言
标签闪现（`已开 tty-1` + tab bar frame），从未验证 pane 内 shell
真正运行并回显（见 `check-tty-nested-node.mjs` 头注释与
`docs/c6os-uya-agent-multi-comm-hang-design.md` 未覆盖项）。

## 背景（代码事实）

`/tty` 语义（`check-tty-nested-node.mjs` 头）：agent 保留新 pty pair
的 master 端；fork 出的子进程打开 slave、setsid、TIOCSCTTY、
dup2 到 0/1/2、exec `$SHELL`；agent 从 master 读输出渲染标签页，
用户键入转发为 master write。两条 agent 运行路径在此分叉：

- 真模块路径（页面默认）：`runModule()` / `_moduleHostStep()`，
  agent 是 kernel module instance，无 guest proc 记录；
  fork 以 syscall 56/57/58 到达，`currentProc` 仍是 shell。
- 容器回退路径：已安装 program 子进程，有 proc 记录，
  fork 走 direct replay（`sysForkDirect`），子进程由
  wait4 的 `_stepChild` 或 pair 步进驱动。

pane 子进程由谁 step、shell 是否被停、master 是否对 agent 可读，
是三条链路的关键分叉点。

## 假设（按优先级，两名 worker 分别证实/证伪）

- H1 子进程未被调度：模块路由 fork 无人 step（无 proc 的
  `_pairStepChildren` 到不了）；或回退路由 agent 阻塞在
  master read/epoll 而从不 wait4，子进程永远没跑。
- H2 子进程被停住：pane shell 的 pgrp 非前台，setjobctl
  触发 SIGTTIN 自停循环；或 TIOCSCTTY/setsid 被拒后
  shell 阻塞在 /dev/tty 读写。
- H3 shell 已运行但输出困在 disc：adapter 的 poll/epoll
  就绪判定不认 pty master 可读，agent 永不被唤醒读 master，
  提示符实际已生成但不可见。
- H4 假死：提示符存在但行规程问题（canonical 未完成行、
  echo 关闭），键入无回显像卡死。
- H5 渲染归属错误：pane 内容应由 agent TUI 帧绘制到 console，
  但适配器/页面侧把 master 输出泵去了别处（或无人泵）。

## 复现任务（[sub-207]，基线 b062c602，只探不改）

- 先跑基线 `node web/x64-alpine/tests/check-tty-nested-node.mjs --case agent`
  确认其现行断言全过（只验"标签出现 + TUI 帧还在"）。
- 在其 harness 基础上加探针（允许 worktree 内未跟踪探针文件，
  禁止 git add）：`/tty` 命中后等 8s 抓帧，再键入
  `echo PANEALIVE207\r` 等 8s；记录标签条、pane 内容、
  是否出现提示符/回显；随后按原流程退出 TUI，
  收集最终 stats（processes 的 argv/state/pgrp、
  traps、fdCounts、ptyCalls 计数）与 adapter 日志中
  fork/exec/pty/setsid/ctty 相关行。
- 判读分层：子进程未生成 / 已生成但未运行 / 运行但被停 /
  已运行但 master 不可读 / 仅输入行规程问题。
- 页面默认真模块路由优先；回退路由能测则测，
  不能测写明边界。探针与日志路径写进汇报。

## 审计任务（[sub-208]，只读）

逐项追两条路由的 pane 生命周期（文件:行号证据）：
agent fork 的到达与处理（模块路由 currentProc 归属、
sysForkDirect 前置条件与拒绝点）、子进程 step 责任
（_stepChild 调用点、schedWait/pairWait 语义）、
exec 后 image 与 pid 保持、setsid/TIOCSCTTY 成功条件、
前台 pgrp 与 SIGTTIN/SIGTTOU 停止逻辑、master 的
poll/epoll 就绪与 read 路径（VFS ptyRead/disc）、
master write 到 slave 行规程的路径、pane 渲染归属
（agent ANSI 帧 vs 页面泵），以及 §6 门禁 ttyRaw 的来源。
输出按嫌疑排序：每项含证据行号、触发条件、与症状的
对应关系、最窄修复落点建议（不实施）。

## 验收

- 复现在任一生产路由上定位 wedge 层级（含子进程状态证据），
  或证明 Node harness 内不可复现并写明边界。
- 修复后：pane 内出现 ash 提示符且 `echo` 往返成功；
  `check-tty-nested-node.mjs` 的 agent case 增加 pane
  提示符 + echo 断言（不许靠放宽既有断言过关）。
- 全量相关门禁绿（tty-nested、pty-shell、single-file-boot、
  uya-agent-container）且 GitHub Tests 全绿后才推送；
  推送后核 live adapter hash 再向用户确认。

## 定位结论（2026-12-09，两处根因，均已亲核）

推论层级与前述 H1/H2/H3 的修正：**真因不在调度缺失（H1）、
也不在 SIGTTIN 自停循环（H2），而在适配器把 guest 的两次
阻塞等待解释错了。** 两处都在 `web/x64-alpine/web/adapter.mjs`。

### 根因一：`_hostWait4` 把 WNOHANG 当成了 0x40

x86-64/musl 的 `WNOHANG` 是 **bit 0**（`1`）；`0x40` 是
`MSG_DONTWAIT`（socket 标志）。旧代码 `(options & 0x40) !== 0`
把 agent 每拍一次的 `waitpid(p.pid, &st, 1)` 判成**阻塞**等待，
于是一头扎进 `for(;;)`：`_stepChild` → `_signalWantsEintr`
→ `_idleOnce`。agent 的主循环因此再也回不到 TUI，console
rings 里的按键（含 `/tty` 之后的全部输入）无人消费 —— 现场
表现为 ring tail 恒定、`arrivedBytes=0`、若干拍后零帧。

证据（`spin-sink.log`，修复前后对照）：`w4 pid=3 ret=3 opt=1`、
`ring3 head=173 tail=155 avail=18 tot=2040` 十二条快照逐字节
相同；修复后 `w4b in pid=3 opt=1 nh=1` / `w4b out ret=0 ms≤67`
（30/30 非阻塞快速返回），`ring3 tail` 155→170 并最终清零。

修复形态（三行，行长 ≤80）：

```js
/* WNOHANG is bit 0 on x86-64/musl.  0x40 (MSG_DONTWAIT) is
 * accepted as a legacy alias so older callers keep working. */
const nohang = (options & 1) !== 0 || (options & 0x40) !== 0;
```

回归面（只读审计结论）：仓内无任何调用方传 `0x40`；调用方
只有 `1`（WNOHANG，agent 每拍收尸）与 `0`（阻塞）；`if (nohang)
return 0n;` 的位置在「单次 `_stepChild` → 死亡检查 `break`」之后，
因此 WNOHANG 下「子进程已死则返回 pid、仍存活才返 0」的 Linux
语义被正确满足；`ash` 的 `waitpid(-1, WNOHANG)` 只在 SIGCHLD 到
达后才发起，修复前后都不挂死。

### 根因二：`_takeHostInterrupt` 把 kill(2) 的 SIGKILL/SIGTERM 吞了

`TTY_DEFAULT_ACTIONS = new Set([1, 2, 3])` 的语义是「默认动作是
终止进程的信号」，但 `kill(2)` 发来的 9/15 不在集合里，于是走到
「取走即丢弃」分支（`adoptedDropped`）。`/tty` 面板的关闭链
`\x02x` → `atabs_close_active()` → `atabs_user_close(id)`
→ `atabs_user_kill(pane)`（`src/agent/ag_user.uya:96-103`）
→ `atabs_user_kill_pid(3)`（`:78-88`）发的是
`kill(-3, SIGKILL)` + `kill(3, SIGKILL)` 再**阻塞** `sys_waitpid(3, &st, 0)`
—— 信号被吞 ⇒ 子进程永不进入 done ⇒ 发送方的阻塞收尸永远
等不到，agent 主循环就此停摆（关闭后 115k 拍零帧、ring 停在
`\x10\x1b\x03`）。

证据（`spin-sink.log`，关闭时刻）：`wq2 kill sig=9 target=-3`
+ `wq2 kill sig=9 target=3`（正是 atabs_user_kill_pid 的「先组后
单 pid」签名）→ `k3 tpid=-3 sig=9 ret=0` / `k3 tpid=3 sig=9 ret=0`
→ `i3 at=syscall pend=256`（`1<<8`，信号 9 在 pending 位）
→ `sigd3 sig=9 where=syscall`（被 take）→ 但 `dead3` 始终 0。
修复后同一位置变为 `sigd3 act=term sig=9 pid=3` →
`dead3 guestsignal ec=137 ts=9`（`128+9`，正确的 WIFSIGNALED
语义）→ `w4 pid=3 ret=3`（收尸成功）→ `pgrp3 closemaster fd=7`
→ 同一帧 `fscan hit=kai / guan / ask`（`已开 tty-1（/bin/sh）`、
`已关 tty-1`、main 屏一起画出来）。

修复形态：新增常量并合并判据（不改 pid1 保护分支）：

```js
/* kill(2) 发来的、默认动作同样是终止的信号：取走即执行，
 * 不能吞掉 —— 吞掉会让发送方的阻塞 waitpid 永远等不到收尸。 */
const KILL_DEFAULT_ACTIONS = new Set([9, 15]);
...
if (!TTY_DEFAULT_ACTIONS.has(sig) &&
    !KILL_DEFAULT_ACTIONS.has(sig)) {
```

### 门禁侧的三条判据修正（不改产品行为）

`check-tty-freeze-node.mjs` 原判据有三处与产品/ash 真实行为不符，
已用 `docker run -i -t alpine:3.22 /bin/sh` 逐条取证：

1. `已开 tty-` 在 `/tty` 之后 30s 窗口内**结构性不可达**：
   `atabs_user_open` 在 `atabs_push_tui()`+`atabs_switch_to(id)`
   之后才产生回执（`src/agent/ag_user.uya:298-304`，调用方
   `src/agent/ag_plan_pump.uya:697-701`），而 `tui_build`
   （`src/term/tui/screen.uya:1385-1389`）在活动 pane 时**直接
   return，父层一个块都不画** ⇒ 回执只在关闭那一帧首次进帧。
   判据改为「pane 打开证据」（`[tty-` / `tty-1` / `/ #`），把
   `已开 tty-` 的断言移到**它真正可见的关闭帧**（也不许放宽：
   失败即红）。诚实失败回执（`fork 失败` 等）仍然判失败。
2. `sleep N &` **不打印** `[1]`：busybox ash 唯一的
   `printf("[%d] ")` 在 `fg_bgcmd` 的 FORK_BG 分支
   （`build/wasm-linux/busybox-src/shell/ash.c:4806`），即 `bg`
   命令；`&` 启动不打。docker 亲测：`jobs` → `[1]+  Running`。
   判据改为先 `jobs` 再等 `[1]`。
3. `[ -t 0 ] < /etc/passwd … echo T0FYES` 的判据
   `includes('T0FYES')` 恒真（**命令回显行本身含该 token**）。
   docker 亲测 `[ -t 0 ] < /etc/passwd` 返回 1 ⇒ 正确输出 `T0FNO`。
   判据改为「token 独占一行」（`tokenLine`）。

### 门禁结果与验收对照

`suites-freeze-spin6am.log`：`tty-freeze ok 10.69 s`；
`build/ci-suites/tty-freeze.log` `PASS: tty pane input reaches the
TUI (no SIGTTIN spin).`；TRACE 关键字段 `pane.ok=true`、
`arrivedBytes=3709`、`paneClosed=true`、
`ctrlp.arrivedBytes=10526`、`episode.kill=2`、`ttyAnswer="[tty-"`；
TAIL 里 `PANEOK9` 双命中、`[1]+ Running sleep 3`、
`READY=hello-tty`、`T0YES`、`T0FNO` 全部真实回显。
自旋门未放宽（`SPIN_LIMIT=1000` 原样）。

仍待办（验收清单要求）：`check-tty-nested-node.mjs` 的 agent
case 增加 pane 提示符 + echo 断言（不许放宽既有断言）；
`pty-shell`、`single-file-boot`、`uya-agent-container` 门禁全绿。

### 回归批（7 套件，tty 副本 `953bb2c7`）

`single-file-boot` 73.53 s、`kill-semantics` 0.76 s、`pty` 1.03 s、
`pipe2` 5.14 s、`isatty` 1.80 s、`tty-nested` 7.22 s 全绿；
`tty-freeze` 10.69 s 绿。**`pipe-not-pty` 红**（1 条子句）。

该红**不是本次改动引入的**，三角对照：
- HEAD `5bae980` 工作树内直跑：**红，5 条子句**；
- tty 线起点 `7036c7b`（`sub283-pristine2`）直跑：**红，5 条子句**
  （两者首条失败子句逐字相同）；
- tty 副本：**红，1 条子句**（`cat /etc/passwd | stty size` 仍答
  `24 80`，即「读端是内核 pipe 时仍按 console pty 作答」）。
即该缺陷在两条基线上都已存在，tty 副本的 `_ptyAt(fd)` 反而把它
从 5 条子句收敛到 1 条。而且它在 HEAD 的 `run-node-suites.mjs` 里
**未注册**（只有 tty 副本注册），也不在本设计的验收清单里。
故集成时**不把 `pipe-not-pty` 加进门禁**，只在文档记这一行既有红；
`tty-freeze` 才需要注册为门禁。

### 决定性实验：两处小修不足以修好 pane（2026-12-09 亲核）

在 HEAD `5bae980` 的工作树里只打 WNOHANG + `KILL_DEFAULT_ACTIONS`
两处小修（adapter sha 保持其余不动），并注册 `tty-freeze` 后：

- `tty-freeze` **FAIL 129.05 s**，6 条子句全红，其中
  `pane = {ok:false, arrivedBytes:0, ...}`、
  `episode.sigttin = 4437299`、`episode.tiocgpgrp = 4437299`
  ⇒ pane 输入 0 字节、`kill(0,SIGTTIN)` 自旋 400 万次、
  `paneClosed=false`、Ctrl-P 0 字节；
- `tty-nested` ok 7.18 s（两 case 全过，无回归）。

结论：**两处根因只是必要条件，不是充分条件。** 自旋的成因是
pane 子进程的 `/dev/tty` 仍解析到 console 对（`tiocgpgrp` 答 console
前台，与其自身 `getpgid` 不等 → `killpg(0,SIGTTIN)` 循环）；要修好
必须把「按**会话**解析控制终端」和「被 step 的后代让位给祖先」这两
块机制一并移植。后者在**已验证的 pipe 补丁里已经预置**
（`GuestYield` / `_steppedUnderWait` / `_stepStack`），故集成顺序取
**先 pipe 后 tty**：pipe 补丁已亲核可干净应用到 `5bae980`
（结果 sha `ebbf84c2…`），tty 只需在其上补差异。

补充（只读审计）：现存 `sub283-work2/tty-fix.patch` **不可用** —— 只
覆盖 16/72 hunk，实测在 HEAD 上 3 处失配、在 pipe 底座上 12 处失配；
tty 线相对 `7036c7b` 的 72 hunk / 2513 新增行里 **1598 行是 TEMP
调试**，实质约 915 行。`check-tty-freeze-node.mjs` 从未进过 git，集成
时必须一并入库，否则 `tty-freeze` 套件会因缺文件而红。

### 验收条款修正：agent case 的 pane 断言必须换 boot 形态（2026-12-09 亲核）

原验收写「`check-tty-nested-node.mjs` 的 agent case 增加 pane
提示符 + echo 断言」。实做时亲核发现：**该 case 在现有两资产
（`busybox-sh-uya.wasm` + `uya-agent-tui.wasm.gz`）runModule 路由上
结构性地到不了 pane**，单加断言只会常红：

- `build/uya-agent-tui.wasm.gz` 解出的模块只有 **5 个 import**：
  `linux.syscall`、`env.__x64_host_arge{nc,c}`、`env.__x64_host_env`、
  `env.__x64_host_arg` —— **没有** `__x64_host_fork/wait4/execve`；
- 于是 `/tty` 的诚实回执是 `fork 失败（进程/内存不够）`（agent case
  原本之所以绿，是因为 accepted 集里收了这句诚实回执）；
- `docs/x64lang-page-pty.md`「仍然缺的」D1 已记同一件事。

`check-tty-freeze-node.mjs` 的文件头写明它**故意替换**了这个旧两
资产 boot：「This replaces the old two-asset boot … under which
`/tty` answered 叉失败 and the case never exercised a pane at all」。

因此正确的验收落点是：**把 agent case 的 boot 换成 container 单文件
路由**（`image-uya.c6img.gz` + `modules:{…}`，agent 经 `execve` 走 PATH
起，有 direct replay fork），再在该 case 里断言 pane 提示符 + echo
往返。两者必须配套：只换 boot 不加断言语义不足，只加断言则必常红。
另外 echo 判据**不能**单用 `split(marker).length > 2`（TUI 聊天框的
回显会把裸计数刷绿，已实测复现）；必须**锚定在 pane 提示符已出现**
之上。

### 集成路上的第三处相互作用：墙钟 sleep 打断 console `/dev/tty` 读

把 tty 净修复叠到 HEAD 基座后，`tty-freeze` 仍有**一条**恒红子句
（`read x < /dev/tty` 超时 + 连带 `[ -t 0 ]`）：

```
FAIL: timeout waiting for read from /dev/tty; job control: read < /dev/tty failed;
      [ -t 0 ] false on the terminal
```

四腿矩阵（每格都是亲跑）把归属钉死：

| 基座 | 结果 |
|---|---|
| `7036c7b` + tty 净修复 | **PASS**（10.47 / 10.55 / 10.69 s，3/3） |
| `7036c7b` pristine | FAIL 128.69 s（子句是 **pane 冻结**，不是这条） |
| `b74d15dc` + tty（= `7036c7b` 的**直接子提交**） | **FAIL 100.39 s**（就是这条子句） |
| HEAD `5bae980` + tty（± pipe） | FAIL 100.4–100.5 s（同一条子句） |

即引入者就是 `b74d15dc`
（`fix(web/x64-alpine): answer 127/8 locally (even with a relay) and
make sleep take wall time`），与 pipe 补丁、与三方合并都无关。

该提交在 adapter 上只改 `instantiateGuest` 与 `stats`，两类改动互不
重叠，可干净拆分；拆分实验（亲核）：

- **回退「墙钟 sleep」、保留 127/8 `LocalIcmpHost`：2/2 绿**（10.35 /
  10.38 s）；
- 保留两者：红。

故元凶是**墙钟 sleep 那一半**（`hostSleepNs` / `hostSleepTimespec`，
即 `sleep N` 必须在宿主真的耗掉 N 秒墙钟的那套实现）。它的循环每轮
做四件事 —— `tty.poll(0)`、`self._checkInterrupt('sleep')`、
`self._beat()`、`sleepBlock(slice)`/`_idleOnce()` —— 其中
`_checkInterrupt` 会在宿主 poll 点**取走** console ring 里的字节
（`takeInterrupt()` / `drainInputRing()`），而 console shell 的
`read x < /dev/tty` 依赖这些字节留在环里由 `_pumpConsolePty()` 搬进
master。修法方向是**保留墙钟 sleep，但让 sleep 期间的 poll 点不消费
输入环**（不得删掉墙钟 sleep：`sleep N` 走墙钟是 `b74d15dc` 修的
真实缺陷，`check-sleep-node.mjs` 覆盖它）。

这条路线上已**证伪**、不要再试的：`_ptyAlias` 的
`ownedPtyAliasFds` 登记（2/2 红）、删掉 HEAD 的 asyncify/
`yieldToStepper` 块（1 绿 2 红）、`_hostWait4` 的 round-robin 主体
（HEAD+tty 无 pipe 也 3/3 红）、以及把这条子句当成纯 harness 竞态的
假设（未改产品 3/3 红，harness 修好后仍红）。

## 10 收尾：真正的修法与集成结果

上面第 9 节把墙钟 sleep 判为**触发者**是对的（拆分实验把 ICMP 那一半
排除得干干净净），但它只开出了竞态窗口，不是丢失字节的地方。逐字节
排除后的机理是 `LineDiscipline` 的**双队列**：canonical 读走 `line`、
raw 读走 `rawBytes`，`pendingQueue()` 按**当前** ICANON 位二选一，
而 `setTermios` 改 ICANON 时**不迁移**已在队里的字节。于是
"字节到达时 discipline 处于 raw、读之前已回到 canonical" 的序列把
10 字节永久留在 `rawBytes` 里：canonical 读只查 `line`，探针连续
12 次都读到 `pendingInput()=0, line.length=0, rawBytes.length=10`，
正是永久 EAGAIN。墙钟 sleep 的作用只是把那个序列变成常态。

修法（`web/x64-alpine/web/tty-host.mjs`，`LineDiscipline.setTermios`）：
在赋新 flags 之前记下 `wasCanonical`，翻转时迁移队列 —— 切到
canonical 时把 `rawBytes` 按新 `iflag` 做 CR/NL 映射
（`IGNCR` 丢弃、`ICRNL` → `\n`，`\n` 在 `INLCR` 时 → `\r`）后
`concat` 到 `line` 头部并清空 `rawBytes`；切离 canonical 时反向
`rawBytes = line.concat(rawBytes); line = []`。`resetTermios` 只在
构造函数里调用，故无同类风险；`PtyDiscipline extends LineDiscipline`
未重写该方法，继承即可覆盖。同批还修了 harness 一处判据竞态
（`T0` 令牌在两次等待之间取值），断言本身未放宽。

集成后的验收（全部在集成分支上亲跑）：

- `tty-freeze` **3/3 绿**（12.87 / 13.04 / 13.46 s），pristine 基线是
  128.69 s 冻死；`single-file-boot` ok 75.50 s；`tty-nested` ok 7.69 s
  （agent case 17 checks / nested 24 checks，两条被路由改造丢掉的断言
  已按可达证据补回：进程行的 `state==='done'` + `exitCode===0` +
  无 `moduleRuns`，以及 agent execve 的 envp 携带三个离线端点变量）。
- 回归批（`seq,pipe2,isatty,pty,kill-semantics`）5/5 绿。
- 全量门禁 **64/65**。唯一的红是 `parity`，它在未改动的 pristine
  `5bae9807` 上同样红（`AssertionError: /^BUILD /`，`TEST_TRAP direct:
  trap at 0x406f30 reason 0x4`），属既有红，不在本次改动范围内。

集成时另修了一处**计数缺陷**（不是行为回归）：我的 pipe 提交给
`sysFcntl` 加的 `pipeEndAt` 快路径自答 F_GETFD/F_SETFD/F_GETFL/F_SETFL
却不 `bump(72)`（只有通用尾部走 `kernelCall(72)` 才计数），使
`stats().syscalls` 的"guest 问了什么"完整性依赖 fd 恰好指向谁；
`case 3:` 的 `pipeEndAt` 分支又同时 `bump(3)` 与 `kernelCall(3,…)`，
一次 guest close 记两次。前者让语料里 `sh -c printf … | sort -r |
head -n 2` 的 `fcntl` 记丢（1 → 0），后者让 `close` 恰好翻倍
（10 → 20）——两版的 rc（0）与输出（`c\nb\n`）完全一致，正是"计数
而非行为"的证据。修好后门禁回到 `numbers=27 lost=0`。
