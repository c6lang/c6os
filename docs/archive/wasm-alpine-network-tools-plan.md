> **已归档（2026-12-07）**：本文件描述的是Wasm Alpine 网络诊断工具计划，现行文档是 [web/alpine/README.md](../../web/alpine/README.md)。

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

## Ctrl+C 中断 ping（2026-12-01 用户反馈）

现象：公开页里跑不带 `-c` 的 `ping` 时，`Ctrl+C` 无法停止，持续刷
`ping: recvfrom: Resource temporarily unavailable`，提示符回不来。

设计/根因假设：当前 VINTR（0x03）只在 `ttyRead()`（guest 从 fd 0
`read`）时被行规程消费并转成 SIGINT。`ping` 不读 stdin，只循环
`sendto`/`recvfrom`，因此 0x03 永远留在 SAB 输入环里，前台 ping 收不到
SIGINT。真实内核在输入 VINTR 时立即向前台进程组发 SIGINT，与进程是否
正在读 tty 无关。

修复边界：
- 在 SAB 输入环上增加**主动取出 VINTR** 的只读接口（消费到第一个 0x03，
  丢弃同一行更早的普通字节，符合行规程）；页面仍只写真实按键 0x03。
- `linux-host.syscall()` 在每个 guest syscall 边界检查该接口；若取到
  VINTR，调用已有的 `sysSignalSend(SIGINT, proc.pid)`，并向当前 syscall
  返回 `-EINTR`。不按程序名特判，不伪造信号；NUL/普通文本不受影响。
- 保留现有 `ttyRead()` 的 VINTR 路径作为回退，避免双重投递。
- 行为变化 bump `ASSET_VERSION` 到 13，重新打包 `web/alpine` 并跑 live。
- 加真实浏览器回归：guest `ping 127.0.0.1`（无 `-c`）运行后发 Ctrl+C，
  必须在数秒内回到 ash 提示符，不再有连续
  `ping: recvfrom: Resource temporarily unavailable`，随后 `echo` 仍可执行。
  测试可用本地 ICMP echo 测试端点；产品路径仍是公开 relay 的真实
  `/icmp`，不伪造。
- 未部署/不可用 `/icmp` 时 ping 仍必须明确报错，不允许用 Ctrl+C 路径
  掩盖网络错误。

## 公开 relay 连接数限制与 qq.com（2026-12-01 用户反馈）

现象：公开页执行 `curl https://qq.com` 输出
`Connecting to qq.com (113.108.81.189:443)`，随后
`wget: can't connect to remote host (113.108.81.189): Host is unreachable`。

根因：不是 qq.com 或 relay 出网失败。本机和 relay 服务器都能直接
TCP/TLS 到 `113.108.81.189:443`；relay nginx 的 access/error log 显示该
请求被 `limit_conn uya_relay_conn` 以 503 拒绝——公开入口每 IP 只允许
2 个并发连接，同一 NAT 出口上的验证/页面残留连接会占满额度。浏览器
WebSocket 的 `error` 事件把 503 表现成 `EHOSTUNREACH`，BusyBox wget 因此
打印 “Host is unreachable”。

修复/部署：
- 只把公开 `/public/connect`、`/public/icmp` 的 `limit_conn` 从 2 调到
  8，保留 Origin 白名单和 `limit_req`；私有 token 入口不变。2026-12-01
  在 `sz.ersunfu.cn` 执行 `nginx -t` + reload；`/public/health` 返回 200，
  `/public/connect?host=qq.com&port=443` 返回 101。
- live checker 增加真实 guest 回归：`wget -T 30 -q -O /dev/null
  https://qq.com/ ; echo QQ-RC=$?` 必须出现精确的 `QQ-RC=0`，且新
  transcript 不出现 Host is unreachable / can't connect / 503 /
  limit_conn；实际走 `/public/connect` + 真实 TLS，并跟随到 www.qq.com。
- 这是 relay 端 nginx 配置，不在本仓库源码内；公开页和产品代码没有为
  此放宽任何错误或伪造结果。
- 2026-12-05 用并发连接实测了现有每 IP 限制（不修改配置）：从同一出口 IP
  对 `/public/connect` 保持 8 条隧道 → 全部 `101`，第 9 条 → nginx `503`，
  error log 写 `limiting connections by zone "uya_relay_conn"`；`/public/icmp`
  同样 8 条；10 条立刻并发 → `6×101 + 4×503`（`limiting requests, excess
  ~6 by zone "uya_relay_req"`）。三条 location 共用同一个 per-IP 计数
  （token 4 与 public 8 不独立，`/public/icmp` 与 `/public/connect` 抢同一批
  名额），`/public/health` 不带任何 limit，`limit_*_status` 未覆盖所以是
  nginx 默认 HTML `503`。完整策略、验证步骤和注意点见
  `tools/ws-relay/README.md` 的 “Per-IP concurrency / request limits”。

## x64 c6os-wasm 主页面接入 raw socket（2026-12-05）

之前只有 wasm32 `full/` 页面（`tools/wasm-linux/linux-host.mjs`）有
`AF_INET/SOCK_RAW/IPPROTO_ICMP`；线上主页面
（`https://c6lang.github.io/c6os/`，由 `web/x64-alpine` 构建，x64lang 提升
的 Alpine BusyBox + c6os.wasm）里 `ping` 一直停在 “can't create raw socket”。
现在把同一条 `/icmp` 链路接到 x64 侧：

- `tools/wasm-alpine-pages/browser/net-worker.js`：`CMD.SOCKET` 新增
  `kind:'icmp'`（仅 `AF_INET/SOCK_RAW/IPPROTO_ICMP`）；`SENDTO` 同步调用
  既有 `icmpEcho()` 做一次真实探测并把合成 echo reply 排队；`RECV`/
  `RECVFROM`/`POLL`/`CLOSE` 都按 datagram 语义处理，空队列 `-EAGAIN`。
  bundle 用 `node tools/wasm-alpine-pages/browser/build.mjs
  --net-worker-only` 重新生成（`web/x64-alpine/web/` 与 `web/alpine/`
  必须一致）。
- `web/x64-alpine/web/net-host.mjs`：`open()` 放行 raw ICMP；没有
  `net.icmpEcho` 时 `-EOPNOTSUPP`，别的 raw 协议 `-EPROTONOSUPPORT`。
- `web/x64-alpine/web/adapter.mjs`：修掉 `sysRecvfrom`/`sysGetsockopt` 里
  未定义的 `kernelMemory` 绑定（`recvfrom` 带 peer sockaddr 时会抛
  `ReferenceError`，raw 读回包正好走这条路径）。
- 验收：`tools/ws-relay/check-icmp.mjs` 85 条断言（含 raw socket 的 SAB
  级 SOCKET/SENDTO/RECVFROM/POLL/CLOSE 与失败面）；
  `web/x64-alpine/tests/check-ping-node.mjs` 用 FakeRelay 断言真实
  `time=` 行、失败码、Ctrl+C 与不卡死。relay 一侧无需重新部署
  （`/public/icmp` 2026-12-01 已上线，实测 101 + 真实 rtt/ttl）。
- 已知边界：`ping -c N`（N>1）和不带 `-c` 的连续 ping 仍只发一个探测，
  因为 BusyBox 靠 `setitimer`/SIGALRM handler 发后续包，而本 guest 的
  lift/ABI 没有定时器信号；补齐需要 kernel/ABI + x64lang lift 的独立改动。
  详见 `docs/c6os-wasm-ping-raw-socket.md`。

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
