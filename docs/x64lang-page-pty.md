# 页面上的 `/tty` 与 pty：为什么打不开 `/dev/ptmx`，要补什么

## 结论（2026-12-05 实测）

不是"pty 用完了"。页面路径上**根本没有 pty**：`/dev` 是个空目录
（`image/manifest.json` 520 条里只有 `/dev` 与 `/dev/shm`），
`open("/dev/ptmx", O_RDWR|O_NOCTTY)` 直接拿到 `-ENOENT`。agent 里那句
"打不开 /dev/ptmx（pty 用完了？）"是它自己给 ENOENT 配的文案。

```
openLog=[{"p":"/dev/urandom","flags":"0x0","ret":-2},
         {"p":"/dev/ptmx","flags":"0x102","ret":-2}]      # 0x102 = O_RDWR|O_NOCTTY
```

顺带查出的两个既有缺陷：

- `/dev/null` 也不存在：`cat /dev/null` → ENOENT；`echo hi >/dev/null` →
  **EROFS**（ash 重定向带 `O_CREAT`，`vfs.mjs:460` 对未知路径 + `O_CREAT`
  直接回 `-EROFS`），而且**每次失败的重定向都会把整个 guest 打死**：
  `x64lang: bad guest address 0x0000000000000001 width 1`，rc=134。
  也就是说今天 `2>/dev/null` 不是"失败"，是"会话崩"。
- uya-agent 的 wasm 模块**没有 fork 桥**：`fork(57)`/`clone(56)`/`vfork(58)`
  根本到不了 adapter（模块 imports 只有 `linux.syscall` +
  `__x64_host_arg*`，也没有 asyncify 导出），而 busybox guest 的 imports 里
  有 `__x64_host_fork/wait4/execve` + 4 个 asyncify 导出。所以在 /tmp 里把
  pty 假实现补上之后，`/tty` 的下一步失败是 `fork 失败（进程/内存不够）`。

## 分层与归属

| 层 | 位置 | 归属 |
| --- | --- | --- |
| agent ELF（已 lift） | `~/.local/bin/uya-agent` 的 `term_pty_*`/`atabs_user_*` | pty 调用序列，不可改 |
| lift 产物 | `build/uya-agent-tui.wasm.gz`、`build/busybox-sh-uya.wasm` | 是否有 fork/asyncify 桥就在这里决定 |
| adapter（JS） | `web/adapter.mjs`：`:2551` 分派、`:1299/:1304` open、`:1974` ioctl、`:2206` poll、`:2995` `_hostFork`、`:3014` `_hostWait4` | 指针/flag 翻译、宿主侧 ioctl、唯一的进程调度器 |
| 宿主 VFS（JS） | `web/vfs.mjs`：`:449` open、`:459` ENOENT、`:460` EROFS、`:95` `writeStat`（无 `S_IFCHR`、`st_rdev` 恒 0） | 路径→对象→fd；pty 对象必须在这里出生 |
| wasm 内核 | `abi/wasm-linux/wasm_syscall.c6` | fd→对象表；ioctl 白名单。A/B 阶段**不需要改内核**（`sysIoctl` 在进内核前就被 JS 拦掉） |
| tty 宿主服务 | `web/tty-host.mjs` | 单控制台 tty；pty slave 的行规程可以复用它 |

## 已落地：A+B（2026-12-05，纯 JS，无内核改动）

现在 `/dev` 不再是空目录，`/tty` 已经走过 `open("/dev/ptmx")` 与
`/dev/pts/0`，卡在下一层（fork）。实测（真实 agent，
`MODE=agent node /tmp/ptyfix/drive.mjs`）：

```
openLog=[{"p":"/dev/urandom","flags":"0x0","ret":-2},
         {"p":"/proc/self/stat","flags":"0x0","ret":3},
         {"p":"/dev/ptmx","flags":"0x102","ret":3},      # master fd 3
         {"p":"/dev/pts/0","flags":"0x102","ret":4}]     # slave  fd 4
transcript: / · /tty
            · fork 失败（进程/内存不够）
```

### Phase A：devfs 与字符设备 stat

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
  `bad guest address`**。ash 重定向的 lift 缺陷本身仍在（见"仍然缺的"），
  只是最常见的触发点没有了。

### Phase B：最小 pty

- `web/vfs.mjs` 有 pty 表（`this.ptys`）。`open("/dev/ptmx", O_RDWR|O_NOCTTY)`
  分配最小空闲编号 N、**默认 locked**、返回 master fd；`open("/dev/pts/N")`
  返回同一对的 slave fd；两者都从同一个 256 槽 fd 池（`FD_FIRST..FD_MAX`）
  出号，所以 `dup`/`fd` 上限语义不变。
- 两条字节环：master→slave 走 **控制台的行规程**（`tty-host.mjs` 的
  `PtyDiscipline extends SabTty`，只重写 `write()`（回声/从端输出落到
  本对的 slave→master 环）与 `readInto()`（不 `Atomics.wait`），
  `processByte`/`deliver`/`setTermios`/`getTermiosFlags` 全是线上那份代码）；
  slave→master 是 slave 输出，走 `SabTty.writeGuest` 的 `OPOST|ONLCR`。
- 语义（每条都有断言）：

  | 操作 | 行为 |
  | --- | --- |
  | read 空 master | `-EAGAIN`(-11)，**不是 0**：agent 把 `<=0` 当"本帧没数据"、0 是 EOF |
  | read 空 slave | `-EAGAIN` |
  | read 对端已关 | `-EIO`(-5)：Linux 对 hangup 的答案，agent 同样只当"本帧没数据"，不会被误认成它的 `-2` 关闭哨兵 |
  | lock 未解时 open `/dev/pts/N` | `-EIO`(-5)（Linux devpts） |
  | 对已销毁的 N open/stat `/dev/pts/N` | `-ENOENT`，且下一个 `/dev/ptmx` 复用同一编号 |
  | `TIOCSPTLCK` | 返回 0（arg 指针，写 0 = 解锁；非 0 加锁）；非 master → `-ENOTTY` |
  | `TIOCGPTN` | 返回 0 并把 N 写进 guest 指针 |
  | `TIOCSCTTY` | slave → 0（否则 agent 的子进程"not a tty"退出）；master → `-ENOTTY` |
  | `TIOCSWINSZ`/`TIOCGWINSZ` | 每对一份 winsize（master 设、slave 读） |
  | `TCGETS`/`TCSETS` | 每对一份 60 字节 termios 镜像；默认 `ICRNL|IXON`、`OPOST|ONLCR`、`CS8|CREAD|B38400`、`ISIG|ICANON|ECHO|ECHOE|ECHOK|IEXTEN`，`VINTR=3`/`VEOF=4`/`VERASE=0x7f`。agent 从不设置 slave termios，所以它拿到的就是这份 |
  | poll | master 只在 slave 侧真有字节（含回声）时 `POLLIN`，`POLLOUT` 常在；对端关了加 `POLLHUP`。由 `c6_wasm_poll_get` → `vfs.ptyPoll(fd)` 回答（内核 poll 对 `OBJ_FILE` 正好问宿主） |
  | close | 两端都关后销毁该对并归还 fd 号 |

- **有意的偏离**：本片的"canonical"只做行编辑（VERASE 删当前行、`^D` 在行首
  = EOF、`ICRNL` 的 CR→NL、ECHO），**不扣留未完成的行**——真正的
  canonical 读要阻塞到换行，而这个 guest 只有一个线程（Phase D 之前），
  阻塞读会把页面钉死。Phase C 在有调度之后再把扣留/阻塞补上。
- ioctl 全在 `adapter.mjs` 的 `sysIoctl` 里、进 `kernelCall(16,…)` 之前拦截，
  guest 指针一律先过 `guestRangeOk`；内核层面 pty fd 仍是 `OBJ_FILE`，
  所以 A/B **不需要重编 `c6os.wasm`**。

## 分阶段

- **A 设备文件系统（已落地，见上）**：`installImageExtras` 造 `/dev/null`、
  `/dev/zero`、`/dev/tty`、`/dev/ptmx`、`/dev/pts/`；`writeStat` 支持
  `S_IFCHR` + `st_rdev`；`getdents64` 报 `DT_CHR`；`read`→0、`write`→吞掉。
  验收已在 `tests/check-pty-node.mjs --case devfs` 里钉死。
- **B 最小 pty（已落地，见上）**：`/dev/ptmx` 分配一对 + 一个 fd，
  `/dev/pts/N` 打开同一对的另一端，两个字节环；`read` 空时返回 `-EAGAIN`
  （agent 把 `<=0` 当"没数据"、`-2` 当"pane 已关"）；adapter 拦
  `TIOCSPTLCK`/`TIOCGPTN`/`TIOCSCTTY`/`TIOCSWINSZ`/`TIOCGWINSZ`/
  `TCGETS`/`TCSETS`，poll 报可读。验收在 `check-pty-node.mjs --case pty`
  与真实 `/tty` 的下一句错（fork 失败）。
- **C slave 行规程/termios/winsize/echo**（3–5 天）：本片已经复用了
  `tty-host.mjs` 的 canonical/erase/CR→NL/ECHO/`OPOST|ONLCR`/`^D` 与每对一份
  termios/winsize，**还没做**的是：真正的 canonical 扣留（阻塞到换行，
  需要 D2 的调度才敢阻塞）、`IEXTEN` 的 `VWERASE`/`VKILL` 完整集合、
  master 关闭 → SIGHUP、`TIOCSWINSZ` 触发 SIGWINCH。
- **D fork + 协作调度**（真正的解锁，1–2 周，含仓外依赖）：
  D1 用 x64lang 重建 uya-agent-tui.wasm，带 asyncify 与
  `__x64_host_fork/wait4/execve` 桥（和 busybox guest 同一套）；
  D2 adapter 让 `_hostWait4` 尊重 `WNOHANG`（现在它先 `_runProcess(child)`
  再判断，交互式子进程会把页面卡死）、按帧做有界步进、slave 无数据时让出、
  收 SIGCHLD。
- **E 控制终端/作业控制**（3–5 天）：每个 pane 的 sessid、前台进程组、
  `TIOCSCTTY` 抢占规则、SIGWINCH、`^C` 只发给前台组、关闭时 SIGHUP。

A+B 已落地：报告的错误已经变成诚实的下一步错误（fork 失败）。要真正看见一个
pane 仍需要 C（补完）+D1+D2；"可用"还要 E。验收命令：

```
node web/x64-alpine/tests/check-pty-node.mjs     # A+B，PASS
MODE=agent node /tmp/ptyfix/drive.mjs            # /tty → fork 失败
```

## 仍然缺的（C/D/E 之前不要当成"能用"）

- **fork 桥是唯一的门槛**：agent 模块没有 asyncify、也没有
  `__x64_host_fork/wait4/execve` 导入，所以 `/tty` 现在停在
  `fork 失败（进程/内存不够）`——这是 pty 通了之后的第一句真话，不是 pty 的
  问题。
- **`_hostWait4` 仍不尊重 `WNOHANG`**（`adapter.mjs:3014` 先
  `_runProcess(child)` 再判断），交互式子进程一旦存在就会把页面卡死；必须和
  D2 一起改，不能之后补。
- **`/dev/urandom` 仍是 ENOENT**（manifest 里没有），agent 容忍它，但它是同一个
  devfs 缺口；要补就在 `EXTRA_DEVICES` 里加一个随机源行为。
- **ash 重定向失败的 lift 陷阱**（`bad guest address 0x1`）是独立的 guest
  构建缺陷：`/dev/null` 让最常见的那条路不再触发，但别的失败重定向仍会打死
  会话。
- **每个 pty 对占一个 270 KB 的 SAB**（复用 `SabTty` 的代价：
  `createTtySab()` 是 `CTRL+8K+256K`）。一个 pane 无所谓，几十个 pane 要改成
  共享一个 SAB 或把行规程抽成不依赖 SAB 的类。

## 别的相关事实

- 内核可复现重建：`make build/wasm-load/c6os.wasm
  WASM_C6=/home/winger/.c6os/bin/c6.bak` → 0.56 s，产物与入库的
  `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` 逐字节一致
  （`77d27fc9…3cc93`，515,479 B）。A/B 不需要改内核，所以没有二进制 churn。
- 可以复用/参考：`tools/wasm-linux/pty-shim.c`（原生 wasm32-linux 客机的
  shim，不适用于已 lift 的 agent）、`tools/wasm-alpine/src/shim/musl-compat/`
  的常量、`abi/wasm_abi.h:241-274` 的 termios/ioctl 定义、
  `web/tty-host.mjs` 的行规程。
- fd 池是 256（`vfs.mjs:63`），一对 pty 占 2 个；内核不会为 file 对象睡眠
  （`wasm_syscall.c6:1037`），空闲 pane 需要宿主有界等待，否则空转。