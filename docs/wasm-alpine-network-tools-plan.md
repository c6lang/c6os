# Wasm Alpine 网络诊断工具计划

## 目标

用户反馈线上 Alpine TTY 里没有 `ifconfig`、`ping`、`curl`，也没有
`uya-agent` 入口。补上这些入口，但只在真实可行的范围内实现：

- `ifconfig`：编译 BusyBox `ifconfig`，由宿主 VFS/`ioctl` 提供真实的
  guest 虚拟 `lo`（127.0.0.1/8）。外部 TCP/UDP 是 userspace relay，
  guest 没有可配置的物理网卡/IP，输出必须如实说明，不伪造 `eth0`。
- `curl`：镜像内提供 **curl 兼容层**（真实请求仍由 BusyBox wget +
  relay/TLS 完成），覆盖常用 `-s/-S/-L/-k/-o/-O/--version` 和 URL；
  不支持的 curl 特性必须明确报错。它不是 libcurl，help/README 必须写清。
- `ping`：用户选择新增 ICMP relay。host 侧把 guest 的
  `AF_INET/SOCK_RAW/IPPROTO_ICMP` 映射为 `icmp` socket；net worker 经
  relay 的 `/icmp?host=` 端点转发 echo 请求；relay 用宿主真实 `ping`
  测量并回送合成 echo reply，guest BusyBox ping 解析真实 RTT。公开
  relay 若尚未部署 `/icmp`，页面必须明确报“ICMP relay unavailable”，
  不能静默退化成 TCP ping 或伪造 echo。
- `uya-agent`：Alpine 页脚/帮助里加可见的 `agent.html` 链接；旧 TUI
  本身仍由站点的 `agent.html` 提供。
- 交互对齐：Tab 补全放在页面行编辑器
  （`tools/wasm-alpine-pages/browser/alpine-page.js` 直接消费 Tab 字节，
  不写进 guest ring）；guest 不再编译 `FEATURE_EDITING` /
  `FEATURE_TAB_COMPLETION`——宿主不是真正内核 PTY，libbb lineedit 的
  poll/read 拿到 EAGAIN 并返回 -1，ash 把 -1 当 `NODE_EOF`，交互 shell
  打印提示符后立刻退出。彩色 `ls` 仍由 `FEATURE_LS_COLOR` +
  `FEATURE_LS_COLOR_IS_DEFAULT`（由 `/etc/profile` 的 `LS_COLORS` 驱动）
  提供；不把 PS1 改成 ANSI，避免破坏现有提示符断言。`grep --color`
  不在 BusyBox 1.38 支持范围。
- 稳定性：`cd` 不存在目录必须只打印 `can't cd` 并回到提示符，页面和
  guest 都要继续存活；加真实浏览器回归。`BusyBox ash` 的 `longjmp` 在本
  构建里没有 Wasm SjLj landing pad，会变成 `unreachable`；用最小源码补丁
  把 `cd` 的错误分支改成返回真实 errno/status 2，并在 `EXEXIT`/`EXEND`
  正常退出路径直接调用 `exitshell()`，不把其他异常隐藏掉。
- `curl` 脚本只能用本镜像 ash 真正具备的构造（`case`/`while`/`shift`/
  `set --`/`exec`）；本镜像没有 `[`/`test` applet，脚本不得使用它们。
  交互 shell 通过 `ENV=/etc/profile` 暴露 `curl()` 函数，实际执行
  `/bin/sh /usr/bin/curl`，最终 `exec /bin/wget`。脚本本身不是 libcurl，
  也不伪造 HTTP 语义。

“和 x64 Alpine 一致”按**命令/可观察行为对齐**落地，不是把 x86_64
ELF 塞进 wasm guest；所有二进制重新用 wasm32-linux 工具链编译/打包。

## 验收

1. `busybox --list` 含 `ifconfig`、`ping`（applet 总数 48）；页面 help 同步。
2. guest `ifconfig` 输出真实虚拟 `lo`（UP/LOOPBACK/RUNNING、127.0.0.1、
   Mask 255.0.0.0），不出现伪造的外部 IP。
3. `curl -sS https://example.com/` 在浏览器 guest 内返回真实
   `Example Domain` body（走 wget + relay + 内部 TLS，协议仍是真实
   HTTPS，允许 BusyBox 的“不校验证书”提示）。
4. `ping -c 1 127.0.0.1`（或 `ping -c 1 example.com`）在本地 relay
   的 `/icmp` 端点下打印真实 echo RTT；relay 不可用时明确报错且非零，
   不伪造 echo、不静默退化成 TCP。`tcping` 可作为额外诊断工具保留。
5. Alpine 页面有可点击的 `uya-agent`（`./agent.html`）链接，live
   checker 断言 `agent.html` 200 且链接存在。
6. ash 里输入 `cd /ho` + Tab 补全为 `/home`；`ls` 在 `TERM=xterm`
   下输出包含真实 ANSI 颜色转义（LS_COLORS 生效）。
7. `cd /definitely-not-here` 只显示 can't-cd 类错误并回到提示符，
   后面 `echo alive` 仍能执行；页面不崩溃。
8. 本地 `check-browser-tty/net/wget`、静态 `check-pages-alpine`、image
   checker 全部通过；Pages 资产版本 bump 到 12，部署后 live checker
   加跑 `ifconfig`、`curl`、`ping` 的真实输出断言（ICMP 依赖公开
   relay 是否已部署 `/icmp`，未部署则 live 明确 SKIP 并记录原因）。

## 边界/风险

- relay 目前是 TCP-only；新增 `/icmp` 是**服务端需要重新部署**的协议
  扩展。仓库内 relay 端点、net worker、guest raw socket 全部实现并本地
  验收；2026-12-01 已把 `relay-server.mjs` 和 nginx `/public/icmp`
  location 部署到 `relay.ersunfu.cn`，`/public/icmp?host=127.0.0.1`
  返回真实 `rttMs`/`ttl`，宿主 `ping` 实测通过。公开 relay 若回退到旧
  版本，页面必须明确报 `ICMP relay unavailable`，不能声称可用。
- 不实现监听/accept、任意 UDP、IPv6 ICMP；relay 只做 IPv4 echo。
- ifconfig 只显示 guest 视角的 loopback；不声称有宿主网卡。
- curl 是 wget 兼容层，不是 libcurl；帮助里列出支持的范围。
- BusyBox 重建、`struct ifreq`/ioctl 布局和 applet 计数容易漂移；
  以真实 browser guest 输出为准，不以静态文本代替。
