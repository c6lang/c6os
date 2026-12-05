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

## 分阶段

- **A 设备文件系统**（JS，0.5–1 天）：`installImageExtras` 造 `/dev/null`、
  `/dev/tty`、`/dev/pts/`；`writeStat` 支持 `S_IFCHR` + `st_rdev`；
  `read`→0、`write`→吞掉。验收：`ls -l /dev` 有 `crw-rw-rw-`，
  `cat /dev/null`、`echo hi >/dev/null`、`echo hi 2>/dev/null` 全 rc 0
  且**不再触发 bad guest address 陷阱**。
- **B 最小 pty**（JS，2–3 天）：`/dev/ptmx` 分配一对 + 一个 fd，
  `/dev/pts/N` 打开同一对的另一端，两个字节环；`read` 空时返回 `-EAGAIN`
  （agent 把 `<=0` 当"没数据"、`-2` 当"pane 已关"）；adapter 拦
  `TIOCSPTLCK`(0x40045431)/`TIOCGPTN`(0x80045430)/`TIOCSCTTY`(0x540e)/
  `TIOCSWINSZ`(0x5414)/TCGETS/TCSETS，poll 报可读。验收：新增
  `tests/check-pty-node.mjs`（fd、GPTN=0、SCTTY=0、空读 EAGAIN、
  master 写→slave 读），以及真实 `/tty` 的下一句错变成 fork 失败。
- **C slave 行规程/termios/winsize/echo**（3–5 天）：复用 `tty-host.mjs`
  的 canonical/erase/CR→NL/ECHO/OPOST|ONLCR/^D，每对一份 termios，
  master 关闭 → SIGHUP。
- **D fork + 协作调度**（真正的解锁，1–2 周，含仓外依赖）：
  D1 用 x64lang 重建 uya-agent-tui.wasm，带 asyncify 与
  `__x64_host_fork/wait4/execve` 桥（和 busybox guest 同一套）；
  D2 adapter 让 `_hostWait4` 尊重 `WNOHANG`（现在它先 `_runProcess(child)`
  再判断，交互式子进程会把页面卡死）、按帧做有界步进、slave 无数据时让出、
  收 SIGCHLD。
- **E 控制终端/作业控制**（3–5 天）：每个 pane 的 sessid、前台进程组、
  `TIOCSCTTY` 抢占规则、SIGWINCH、`^C` 只发给前台组、关闭时 SIGHUP。

最小的两步（A+B）就能让报告的错误变成诚实的下一步错误；要真正看见一个
pane 需要 A+B+C+D1+D2；"可用"还要 E。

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