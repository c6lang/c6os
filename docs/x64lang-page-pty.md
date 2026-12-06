# 页面上的 `/tty` 与 pty：A+B+C+D2+E 已落地，只剩 D1

## 结论（2026-12-05 实测）

**一个真实的 BusyBox ash 现在可以完整地跑在一对 pty 的 slave 上**：宿主从
master 打分、读回显，`stty` 级别的 termios、`^C` 只打前台作业、`SIGWINCH`、
`^D`/EOF、hangup 全部按 Linux 语义生效，且页面在整个过程中一直握着帧
（`tests/check-pty-shell-node.mjs`，27 条断言，0.35 s）。

A+B（devfs/最小 pty）之前已落地；本轮的 C（行规程/termios/winsize/HUP）、
E（控制终端/会话/作业控制）、D2（协作调度）都只在**纯 JS**
（`web/tty-host.mjs`、`web/vfs.mjs`、`web/adapter.mjs`）里做，`c6os.wasm`
一个字节都没动（pty fd 在内核眼里仍是 `OBJ_FILE`，ioctl 在
`kernelCall(16,…)` 之前就被 adapter 拦掉）。

历史背景（保留）：最初页面路径上**根本没有 pty**——`/dev` 是空目录，
`open("/dev/ptmx", O_RDWR|O_NOCTTY)` 拿到 `-ENOENT`，agent 那句
"打不开 /dev/ptmx（pty 用完了？）"是它给 ENOENT 配的文案。

```
openLog=[{"p":"/dev/urandom","flags":"0x0","ret":-2},
         {"p":"/dev/ptmx","flags":"0x102","ret":-2}]      # 0x102 = O_RDWR|O_NOCTTY
```

同时查出的两个既有缺陷（A 阶段已解决其一）：`/dev/null` 不存在导致
`2>/dev/null` → EROFS 并打死会话；uya-agent 的 wasm 模块没有 fork 桥
（D1，见"仍然缺的"）。

## 分层与归属

| 层 | 位置 | 归属 |
| --- | --- | --- |
| agent ELF（已 lift） | `~/.local/bin/uya-agent` 的 `term_pty_*`/`atabs_user_*` | pty 调用序列，不可改 |
| lift 产物 | `build/uya-agent-tui.wasm.gz`、`build/busybox-sh-uya.wasm` | 是否有 fork/asyncify 桥就在这里决定 |
| adapter（JS） | `web/adapter.mjs`：`dispatch` 分派、`sysIoctl` 的 pty 块、`_ptyRaiseSignal`、`_sysSetsid/_sysSetpgid/_sysGetpgid/_sysGetsid`、`_ptyAutoCtty`、`_hostWait4`/`_stepChild`/`_idleOnce`/`_ptySlaveWait` | 指针/flag 翻译、宿主侧 ioctl、会话与作业控制、唯一的进程调度器 |
| 宿主 VFS（JS） | `web/vfs.mjs`：`open`、`writeStat`、pty 表与 `PtyDiscipline`、`pty*` 方法族 | 路径→对象→fd；pty 对与会话记录在这里出生 |
| 行规程（JS） | `web/tty-host.mjs`：`LineDiscipline`（纯策略）+ `SabTty`（控制台 SAB 环） | termios/特殊字符/回声/OPOST，pty 与 console 共用同一份代码 |
| wasm 内核 | `abi/wasm-linux/wasm_syscall.c6` | fd→对象表、信号行。A/B/C/E/D2 **都不需要改内核** |

## 已落地：A（devfs 与字符设备 stat）

- `web/image-extra.mjs` 的 `installImageExtras` 安装 `EXTRA_DEVICES`：
  `/dev`(目录)、`/dev/null`(1,3)、`/dev/zero`(1,5)、`/dev/tty`(5,0)、
  `/dev/ptmx`(5,2)、`/dev/pts`(目录)。`dev` 字段说明行为，`rdev` 用 glibc 的
  `major<<8|minor` 编码。
- `web/vfs.mjs` `writeStat`/`writeStatx` 支持 `kind:'chr'`：`S_IFCHR|mode`、
  真实 `st_rdev`、`stx_rdev_major/minor`；`getdents64` 报 `DT_CHR`(2)，
  `/dev/pts` 顺便列出**活的** slave（它们不是表里的行）。
- 行为：`/dev/null` read→0、write→吞掉、poll→`POLLIN|POLLOUT`；`/dev/zero`
  read→填 0；`/dev/tty` 复用控制台 `SabTty`（adapter 在
  `instantiateKernel` 里把 `this.fs.consoleTty = this.tty`），没有 tty 时
  `-ENXIO`。
- 验收（`tests/check-pty-node.mjs` 的 `devfs` 用例，真实 BusyBox ash）：
  `ls -l /dev` 打印 `crw-rw-rw- 1 1, 3 null` 等行、`ls -l /dev/pts` 打印
  `crw--w---- 1 136, 0 0`；`cat /dev/null`、`echo hi >/dev/null`、
  `echo hi 2>/dev/null`、`exec 3</dev/ptmx` 全部 rc 0，**不再出现
  `bad guest address`**。

## 已落地：B（最小 pty）

- `web/vfs.mjs` 有 pty 表（`this.ptys`）。`open("/dev/ptmx", O_RDWR|O_NOCTTY)`
  分配最小空闲编号 N、**默认 locked**、返回 master fd；`open("/dev/pts/N")`
  返回同一对的 slave fd；两者都从同一个 256 槽 fd 池（`FD_FIRST..FD_MAX`）
  出号，所以 `dup`/`fd` 上限语义不变。
- 两条字节环：master→slave 走行规程（`PtyDiscipline extends LineDiscipline`），
  slave→master 是 slave 输出（`OPOST|ONLCR`）。
- 语义（每条都有断言）：

  | 操作 | 行为 |
  | --- | --- |
  | read 空 master | `-EAGAIN`(-11)，**不是 0**（agent 把 `<=0` 当"本帧没数据"、0 是 EOF） |
  | read 空 slave | 阻塞读（见 C/D2）：有帧源时阻塞，独立 harness 里 `-EAGAIN` |
  | read 对端已关 | `-EIO`(-5)：Linux 对 hangup 的答案 |
  | lock 未解时 open `/dev/pts/N` | `-EIO`（Linux devpts） |
  | 对已销毁的 N open/stat | `-ENOENT`，且下一个 `/dev/ptmx` 复用同一编号 |
  | `TIOCSPTLCK` / `TIOCGPTN` | 解锁/写编号；非 master → `-ENOTTY` |
  | close | 两端都关后销毁该对并归还 fd 号 |

## 已落地：C（行规程、termios、winsize、HUP）

`web/tty-host.mjs` 现在把"终端驱动是什么"完整拆成 `LineDiscipline`（纯策略，
不持有缓冲区以外的设备状态），`SabTty`（控制台）与 `PtyDiscipline`（slave）
都继承它，所以**同一个 pty 上的行为和控制台逐字节一致**。

- **termios**：x86-64 glibc 的 60 字节镜像（4×u32 flags + `c_line` + `c_cc[32]`
  + 两个 speed）。`TCGETS`/`TCSETS`/`TCSETSW`/`TCSETSF` 都在 adapter 里回答；
  `TCSETSF` 先清输入队列再换设置（Linux 顺序）。
- **flag 全集**：iflag `IGNBRK|BRKINT|IGNPAR|PARMRK|INPCK|ISTRIP|INLCR|IGNCR|ICRNL|IXON`
  等；lflag `ISIG|ICANON|ECHO|ECHOE|ECHOK|ECHONL|NOFLSH|ECHOCTL|ECHOKE|IEXTEN`；
  oflag `OPOST|ONLCR|OCRNL|ONOCR|ONLRET`；cflag 透传 `CS8|CREAD|B38400`。
- **特殊字符**（`c_cc` 索引全按 Linux）：`VINTR`/`VQUIT`/`VSUSP`（ISIG，发信号并
  按 `NOFLSH` 决定是否丢队列、`ECHOCTL` 显示成 `^C`）、`VERASE`/`VKILL`/
  `VWERASE`/`VREPRINT`/`VLNEXT`（IEXTEN）、`VEOF`（行首 → EOF；行中 → 先交出
  未完成的行）、`VEOL`/`VEOL2`、`VSTART`/`VSTOP`（IXON，连回声一起吞掉）、
  `ISTRIP`、`INLCR`/`IGNCR`/`ICRNL`。
- **canonical 队列**：Linux 的 N_TTY 是 4096 字节，超了丢弃并（ECHO 时）响铃；
  这里 `lineLimit=4096`，`droppedInput` 计数，不无界增长。
- **winsize**：每对一份；`TIOCSWINSZ` 真的改了才给前台组发 `SIGWINCH`
  （Linux `tiocswinsz`），`TIOCGWINSZ` 由宿主一次性合成。
- **hangup**：master 关闭 → slave 读 `-EIO`、poll 带 `POLLHUP`，并给控制终端
  的会话发 `SIGHUP`；slave 全关 → master 读 `-EIO`；master 写永远接受（Linux
  允许"对着无人 slave 打字"，输入进队列）。
- **`TCFLSH`/`TIOCINQ`(=`FIONREAD`)**：按队列 flush（`TCIFLUSH`/`TCOFLUSH`/
  `TCIOFLUSH`，越界 `-EINVAL`）；`TIOCINQ` 报"下一次读会拿到多少字节"。
- **poll**：master 只在真有字节（含回声）时 `POLLIN`；`POLLOUT` 只在环/队列
  没满时给；hangup 加 `POLLHUP`。pty fd 在内核里是 `OBJ_FILE`，内核 poll 正好
  问宿主（`c6_wasm_poll_get` → `vfs.ptyPoll`）。
- **pty 的默认 lflag 用 Linux 的 `tty_std_termios`**（含 `ECHOCTL|ECHOKE`），
  与控制台那份（内核 `termios_reset()` 的 `0x70`，缺这两个）**有意不同**：
  pty 对是我们自己的设备，没有内核行要"agree"，程序 `TCGETS` 拿到的该是
  Linux pty 的答案。

## 已落地：E（控制终端、会话、作业控制）

内核没有会话表，也没有 `setsid/setpgid/getpgid/getsid`（112/109/121/124），
所以会话身份放在 adapter 的宿主进程表里（它本来就对 pid/pgid 权威）：

- `proc.sid`：0 = 不是会话首领；pid 1 是 session 1 的首领（像 login shell）。
  `setsid(2)` 让调用者成为新会话 + 新进程组首领，返回**新 session id**
  （Linux 的返回值就是 sid，不是 0），已经是组长则 `-EPERM`。
- `setpgid(2)` 按 Linux 检查：目标必须在同会话（否则 `-EPERM`）、会话首领的
  进程组不可改（`-EPERM`）、目标组必须在同会话存在（`-EPERM`）。
- 每对 pty 有自己的控制终端记录 `pair.ctty = { sid, holder, fgPgrp }`：
  - `TIOCSCTTY`：只有**会话首领**能拿（否则 `-EPERM`）；已被别的会话占着时
    需要 `arg != 0` 才抢（POSIX 的 steal 规则，抢的时候给原前台组 SIGHUP）；
    成功时把调用者的进程组设为该终端前台（Linux `proc_set_tty()`）。
  - **自动挂接**：`open("/dev/pts/N")` 不带 `O_NOCTTY`、且调用者是会话首领、
    且该对还没有控制终端时，自动成为它的控制终端 —— 这就是 Linux
    `tty_open()` 的规则（`vfs.onPtyOpen` → `adapter._ptyAutoCtty`）。有了它，
    一个 shell 只要把自己 `exec 0</dev/pts/0 …` 就"在 pane 里"了。
  - `TIOCGPGRP`/`TIOCSPGRP`：没有控制终端 → `-ENOTTY`（Linux）；组号必须 > 0
    且同会话。
  - `TIOCNOTTY`：会话首领 detach 时给原前台组 `SIGHUP` + `SIGCONT`。
  - 持有者退出 → 该对 hangup（SIGHUP）并清空 `ctty`。
- **信号归属**：pty 上的 `VINTR`/`VQUIT`/`VSUSP`、`SIGWINCH`、`SIGHUP` 走
  `_ptyRaiseSignal` → 该对**自己的**前台组，不回落到控制台的全局
  `forePgrp`（`pair.ctty.fgPgrp` 为空才回退）。
- **作业控制（最小但真实）**：控制台的规则是"pid 1 的直接子进程各成一个进程组
  并成为前台"；E 把同一条规则推广到每个 pane —— **持有某个 pane 控制终端的
  那个进程（pane shell）** 的直接子进程各成一个组并成为该 pane 的前台，深层
  fork 继承父组（Linux fork 语义）。作业被收割后前台组交还给 shell。

## 已落地：D2（协作调度）

- `_hostWait4` 不再"跑完子进程再判断"，而是**有界步进**：
  `_stepChild()` 一次步进 = 一次 `_runProcess`，子进程退出 / `WNOHANG` /
  空闲一轮就回到父进程的循环；`WNOHANG` 先判后步进（原来那个"先跑完再看
  WNOHANG"的写法会把页面钉死）。
- **阻塞的终端读**：pty slave 读到空时不再把 `-EAGAIN` 塞回 guest（busybox
  会当成读错误），而是像控制台的 `SabTty.read` 一样**阻塞**在宿主侧：
  每 4 ms 调一次页面给的 `idle` 钩子（= 浏览器的帧槽）再重试，直到有数据、
  master hangup 或信号到来（`-EINTR`）。上限 120 s 只是"页面卡死要响亮失败"，
  不是语义。
- `idle` 钩子是页面唯一的帧入口，**任何深度**的阻塞点都会调到它
  （最外层进程的读、被步进子进程的读、父进程等待时的空闲），所以嵌套
  wait4（shell → 作业 → 更深）也不会把帧吞掉。
- `SIGCHLD`：父进程从 `wait4` 拿到 pid 时向自己的 slot 投一次
  `SIGCHLD`（每个子进程一次，先发再回收槽）。
- **试过但放弃的方案**：在 slave 读处用 Asyncify unwind 把子进程"停放"，
  让控制权真正回到父进程的 wait4 循环。它会在 guest 自己的 asyncify 保存路径
  里 `unreachable` trap——因为这次 unwind 是从**内核回填的宿主 import**
  （`c6_wasm_fs_read` 位于 `kernelCall` 的帧下面）里发起的，跨了第二个 wasm
  实例。现有 fork 桥能动，是因为 `__x64_host_fork` 是 guest 自己的 import。
  结论：帧槽由 `idle` 钩子给（页面真正需要的东西），不为"停放"引入 trap 风险。

## 分阶段（现状）

- **A 设备文件系统**：已落地。
- **B 最小 pty**：已落地。
- **C 行规程/termios/winsize/HUP**：已落地（见上）。
- **D fork + 协作调度**：**D2 已落地**（见上）。**D1 未做**：需要用户外的
  工具链重建 `uya-agent-tui.wasm`，给它 asyncify + `__x64_host_fork/wait4/
  execve` 桥（和 busybox guest 同一套）——那是仓外依赖，本轮不碰
  `tools/x64lang/patches/*`。
- **E 控制终端/作业控制**：已落地（见上）。

## 验收

```
node web/x64-alpine/tests/check-pty-node.mjs        # A+B+C+E，pty 118ms / devfs 544ms
node web/x64-alpine/tests/check-pty-shell-node.mjs  # 真实 ash 跑在 slave 上，27 条，346ms
```

`check-pty-node.mjs --case pty` 的 C/E 断言（全部走导出的 `linux.syscall`，
不碰 VFS 内部）：`TIOCINQ` 计数、`TCFLSH` 清队列/坏队列 `-EINVAL`、`ECHOCTL`
的 `^A`、`IXON` 的 `^S…^Q` 扣留、`TCSETSF` 先清后设、`^C` 发信号 + 清队列、
`NOFLSH` 保留、行中 `^D` 先交行、非会话首领 `TIOCSCTTY` → `-EPERM`、
`setsid` 返回新 sid / 二次 `-EPERM`、steal 规则、`TIOCGPGRP/SPGRP`、
`TIOCNOTTY` 的 SIGHUP、master 关 → slave `-EIO` + `POLLHUP`。

`check-pty-shell-node.mjs` 的端到端路径：控制台上只打一行
`exec 0</dev/pts/0 1>/dev/pts/0 2>/dev/pts/0`（三次普通 open，没有 `O_NOCTTY`，
也没有 `dup2`），第一句 `open` 就按 `tty_open()` 规则把该对变成 pid 1 的控制
终端；之后宿主只跟 master 打交道（`TIOCSWINSZ`、键入、读回显）。脚本化地
验证：`echo` 往返 → `trap "echo WINCHSEEN" WINCH` + 宿主 resize → `cat` 阻塞在
slave 上 → 打一行、`cat` 回吐、`^C` 只杀 `cat`（`$?`=130，shell 活着）→
`exit`。宿主帧计数器在结尾打印（`frames`/`in`/`out`/`sched`/`pty`）。

回归（本轮全 PASS）：
`check-tty-nested-node.mjs`（`--case nested` 与 `--case agent`，见下一节）、
`check-shell-netfs-node.mjs`、`check-vfs-fd-node.mjs`、`check-signal-node.mjs`、
`check-top-ifconfig-node.mjs`、`GUEST=…/busybox-sh-uya.wasm
check-ping-node.mjs`、`tests/x4d/test-x4d.mjs`。

## 2026-12-07：`/tty` 在页面里的现场证据（`check-tty-nested-node.mjs`）

用户报告"在 agent 里按 `/tty` 直接退回 tty，不是新建一个 tty"。用 Node
harness 把真实产品栈（`web/x64-alpine/web/*` + `build/uya-agent-tui.wasm.gz`
+ `build/busybox-sh-uya.wasm` + `c6os/build/wasm-load/c6os.wasm`）跑起来、
包住 `rt._guestDispatch` 记录每个 guest 系统调用后，答案是**它没有退回 tty**：

```
+3342 ioctl(0, TCGETS/TCSETS)                = 0
+3343 open("/dev/ptmx", O_RDWR|O_NOCTTY)     = 3
+3344 ioctl(3, TIOCSPTLCK, &0)               = 0
+3344 ioctl(3, TIOCGPTN, &n)                 = 0     n=0
+3344 open("/dev/pts/0", O_RDWR|O_NOCTTY)    = 4
+3345 ioctl(3, TIOCSWINSZ, 30x100)           = 0
+3348 close(3) close(4)                      = 0
（之后没有任何 fork/clone/execve 系统调用）
```

即 agent 的 `/tty`（`src/agent/ag_user.uya` 的 `atabs_user_open`）把整对 pty
**开好了**（宿主侧 `openPtyMaster`/`openPtySlave` 各 1 次），然后在
`sys_fork()` 上失败，TUI 里出现的通告是 `fork 失败（进程/内存不够）`：agent
进程没死、帧还在、提示符没回来。这仍然是"仍然缺的"里的 **D1**，不是 pty、
不是内核、也不是页面：`sys_fork` 是 `mov $0x39,%eax`（`SYS_fork = 57`）走
`uya_syscall0`，而 agent 模块只 import 了一个 `linux.syscall`——第 57 号
**一次都没出现在系统调用轨迹里**，说明它在 agent 自己的 wasm runtime 里就被
拒了，根本没到 `_guestDispatch`（adapter 的 `sysForkDirect` /
`_directFork` 会分别留下 `[sys] fork(...)` / `[x4d] fork parent=… child=…`
日志，一条都没有）。

### 新增回归：`web/x64-alpine/tests/check-tty-nested-node.mjs`

两个 case，都是无头 Node，直接跑产品栈（不碰 `web/dist/`）：

- `--case nested`（24 条断言，约 3.4 s）：从 guest 系统调用路径开一对 pty
  （`/dev/ptmx` → `TIOCSPTLCK` → `TIOCGPTN` → `/dev/pts/N` →
  `TIOCSWINSZ`/`TIOCGWINSZ` 读回 30x100 → `close(slave)` 后整对仍活着），
  然后让控制台上的真实 ash **fork 一个子进程**把 stdin 接到 slave 上：
  子进程写 `CHILD=$$` → 宿主从 master 打字 → 子进程 `read` 到并回吐
  `GOT=hello` → 子进程 `exit 7` → master 读 **`-EIO`**（不是 0、也不是挂住）
  → `ptyPoll(master)` = `POLLIN|POLLHUP`；空闲时 `POLLIN` 清、`POLLOUT` 在；
  控制台 shell 收到 `OUTER=7` 后，再让它用继承来的 fd 3（那已 hangup 的
  master）跑 `read y <&3`：立刻 `E3=1`（EIO 让 `read` 马上失败，不是 EOF、
  不是挂住）。最后一条断言：每次阻塞等待都真的把帧交回给页面
  （`frames === sched.idles`）。
- `--case agent`（14 条断言，约 3.5 s）：在 worker 里起真实 agent，敲
  `/tty`，断言**用户可见契约**：agent 没有把自己换成 shell、TUI 帧还在屏上、
  `/tty` 的回答是 in-TUI 通告（`fork 失败…` / `已开 tty-` / …，不会是 `# `）、
  Ctrl-C 两次能回到 shell、agent 模块仍是 `uya-agent` 且走 `exit(2)` 退出。
  这条 case 在 D1 修好之前**就该是绿的**：它锁的是"`/tty` 留在 agent 里"，
  不是"`/tty` 一定能开出 shell"。

写页面侧 harness 时的一条硬约束（本轮踩到）：**`idle` 钩子里不能发 guest
系统调用**。`sysPoll` 把 guest 的 `struct pollfd` 数组转发进内核 scratch
（`S_DATA`）后，在 `_schedWaitReady` 的复探回调里**不重新搬运**就再次
`kernelCall(7, S_DATA, …)`；钩子里若再发一次 `poll/read/…`，同一块 scratch
就被覆写，内核于是去 poll 钩子那次的 fd，真正的等待者永远不 ready
（现场：子进程等 fd 0，内核反复 poll 钩子的 fd 3，`revents` 恒 0）。页面
自身不会这样（帧里不发 guest 系统调用），所以这是 harness 的约束；顺带的
加固 hunk 已列在交付说明里，交给 `adapter.mjs` 的所有者。

## 仍然缺的

- **D1：agent 模块没有 fork 桥**（asyncify + `__x64_host_fork/wait4/execve`，
  或者让它的 `sys_fork` 真的走到 `linux.syscall(57)` 用直接模块的回放 fork）。
  所以页面里的 `/tty` 仍然停在 `fork 失败（进程/内存不够）`——这是 pty 通了
  之后的第一句真话，不是 pty 的问题。pty 本身已经能跑真实 shell，连 fork
  出来的子进程也能（`check-tty-nested-node.mjs --case nested`），缺的只是
  agent 侧那一次 `fork`。现场证据见上一节。
- **每个 pane 的控制终端只有"最小作业控制"**：前台组是按"控制终端持有者的
  直接子进程"推出来的，不读 shell 自己的 `tcsetpgrp`（BusyBox ash 在无作业
  控制模式下也不调）；`cmd &` 会抢前台。要完全对齐需要一个真正调用
  `tcsetpgrp` 的 shell，或 D1 之后由 agent 自己设。
- **`TIOCSPGRP` 不检查组是否存在**（只检查会话），Linux 会查同会话是否有该组。
- **`/dev/urandom` 仍是 ENOENT**（manifest 里没有）。
- **ash 重定向失败的 lift 陷阱**（`bad guest address 0x1`）是独立的 guest
  构建缺陷：`/dev/null` 让最常见的那条路不再触发，但别的失败重定向仍会打死
  会话。
- **pty 对不再占 SAB**：C 阶段把行规程抽成 `LineDiscipline` 之后，
  `PtyDiscipline` 只是两个 `Uint8Array` 环（`PTY_RING_CAP = 0x40000`），
  不再 `createTtySab()`，所以几十个 pane 也只有控制台一个 SAB。
- **`-EAGAIN` 的独立 harness 语义**：没有 `idle` 钩子时（Node 里直接打
  `rt._guestDispatch`），空 slave 读仍然返回 `-EAGAIN`，因为没人能打字；
  这不是 Linux 语义，是为可测性保留的入口，页面路径上不会走到。

## 别的相关事实

- 内核可复现重建：`make build/wasm-load/c6os.wasm
  WASM_C6=/home/winger/.c6os/bin/c6.bak` → 0.56 s，产物与入库的
  `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` 逐字节一致
  （`77d27fc9…3cc93`，515,479 B）。A/B/C/E/D2 没改内核，所以没有二进制 churn。
- 可以复用/参考：`tools/wasm-linux/pty-shim.c`（原生 wasm32-linux 客机的
  shim，不适用于已 lift 的 agent）、`tools/wasm-alpine/src/shim/musl-compat/`
  的常量、`abi/wasm_abi.h:241-274` 的 termios/ioctl 定义。
- fd 池是 256（`vfs.mjs`），一对 pty 占 2 个（每个 endpoint 一个 fd；一个
  进程里 `exec 0<… 1>… 2>…` 会占 3 个）；内核不会为 file 对象睡眠，
  空闲 pane 的"睡眠"由宿主的 `_idleOnce()` 有界等待提供。
- `LineDiscipline` 里有一处约定：`E`/errno 一律用**已带负号**的值
  （`E.EAGAIN === -11`），adapter 返回给 guest 时不要再取负。本文件新增的
  代码遵守这条；`adapter.mjs` 里历史遗留的 `-E.` 写法（正数）是既有缺陷，
  本轮未触碰。