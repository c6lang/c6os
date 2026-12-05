# c6os-wasm 的 ping：AF_INET/SOCK_RAW 经深圳 relay `/icmp`

## 现状（本次实测，2026-12-05）

- 深圳 relay 已经部署 `/public/icmp`：用页面 Origin
  `https://c6lang.github.io` 做 WSS 握手得到 `101`，发一帧 echo 拿回
  `{"type":"reply","ok":true,"rttMs":0.021,"ttl":64,"src":"127.0.0.1"}`。
  说明「真实测量 + 合成 echo reply」的服务端一侧可用，**不需要重新部署**。
- 仓库内 relay 端点本地验收 `node tools/ws-relay/check-icmp.mjs` → PASS
  （42 条断言，含 `ping-missing`/`no-answer`/`busy`/`1002` 等失败面）。
- wasm32 页面（`web/alpine`，宿主 `tools/wasm-linux/linux-host.mjs`）已经有
  `AF_INET/SOCK_RAW/IPPROTO_ICMP`：`sendto` 同步调 `net.icmpEcho()`，校验
  type 0 / id / seq 后把「真实测量 + 合成包」排进队列给 `recvfrom`。
- 线上主页面（`https://c6lang.github.io/c6os/`）由 `web/x64-alpine` 构建
  （`.github/workflows/pages.yml` → `tools/wasm-browser/build-x64-alpine.mjs`）。
  这条链路是：

  ```
  x64lang guest (BusyBox ping)
    → web/adapter.mjs (linux_syscall 41/44/45)
    → c6os.wasm  abi/wasm-linux/wasm_syscall.c6
    → c6_wasm_socket_* 宿主导入
    → web/net-host.mjs
    → web/net-bridge.mjs（SAB RPC）
    → web/net-worker.bundle.js（classic Worker）
    → wss://relay.ersunfu.cn/public/connect | /icmp
  ```

  其中 `net-host.mjs` 的 `open()` 只接受 `SOCK_STREAM`/`SOCK_DGRAM`，
  `net-worker.js` 的 `CMD.SOCKET` 也是 `type !== 1 && type !== 2 →
  -EAFNOSUPPORT`；所以 guest 的 `socket(AF_INET, SOCK_RAW, IPPROTO_ICMP)`
  直接失败，`ping` 打印 “can't create raw socket”。这正是当前
  `web/x64-alpine/tests/check-ping-node.mjs` 断言的行为。

## 目标

线上 x64 的 c6os-wasm 页面里 `ping` 走深圳 relay 的 `/public/icmp`：

- `ping -c 1 127.0.0.1` / `ping -c 1 <ipv4>` 打印 relay 宿主真实测得的
  RTT/TTL（`rttMs`/`ttl` 真，echo reply 包是合成的，文档必须这么写）；
- relay 不可用 / `/icmp` 未部署 / 探测失败时，guest 得到明确 errno
  （`EOPNOTSUPP`、`EHOSTUNREACH`、`ETIMEDOUT`、`EAGAIN`），打印 BusyBox 自己
  的错误，**不伪造 echo、不退化成 TCP ping、不把页面卡死**；
- Ctrl+C 仍能把无 `-c` 的 ping 打断并回到 ash 提示符。

## 分解

1. **net worker（`tools/wasm-alpine-pages/browser/net-worker.js`）**
   - `CMD.SOCKET`：`(domain=2, type=3, proto=1)` 记为 `kind:'icmp'`；
     其它 raw 组合 `-EAFNOSUPPORT`/`-EPROTONOSUPPORT`。
   - `CMD.SENDTO`：取出 peer host 与 payload（ICMP 消息，允许带 IPv4 头），
     校验 type 8 / code 0，取 id/seq，复用已有 `icmpEcho({host,id,seq,
     timeoutMs,payload})`；`ok:false` 用现有 `icmpErrno(code)` 映射成 errno；
     `ok:true` 把 `ipPacket`（带 20 字节 IPv4 头，raw socket 读者用它）排进
     socket 队列，返回发送长度。
   - `CMD.RECV`/`CMD.RECVFROM`：队列非空出队（`recvfrom` 带上 `src` 作为
     peer host）；空队列有界等待后 `-EAGAIN`。
   - `CMD.POLL`：队列非空 `POLLIN`，否则 `POLLOUT`。
   - `CMD.CLOSE`：移除 socket；同一 host 的 `/icmp` WebSocket 在最后一个
     使用者关闭时关闭。
2. **`web/x64-alpine/web/net-host.mjs`**
   - `open()` 放行 `SOCK_RAW + IPPROTO_ICMP`（`proto=0` 视作 1）；
     `this.net.icmpEcho` 不存在时 `-EOPNOTSUPP`（宁可失败也不给一个可能伪造
     回包的 fd）。
   - `sendto`/`recvfrom` 继续走 SAB RPC，peer/sockaddr 语义与现有 TCP/UDP 一致。
3. **`web/x64-alpine/web/adapter.mjs` 审计**：raw fd 必须在 `isSocketFd`、
   sendto/recvfrom、getsockname/getsockopt/setsockopt、poll/select、close 上
   都当作 socket；不允许被当成 ifconfig 的 control socket，也不允许 poll 自旋。
   只做必要的最小补丁（JS 侧）。
4. **重建 net worker bundle**：`node tools/wasm-alpine-pages/browser/build.mjs
   --net-worker-only` 重新生成并发布 `web/x64-alpine/web/net-worker.bundle.js`
   与 `web/alpine/net-worker.bundle.js`（两份必须逐字节一致）。
5. **回归**：`web/x64-alpine/tests/check-ping-node.mjs` 从「必须失败」改成
   「必须有真实 RTT」，并断言失败码；`tools/ws-relay/check-icmp.mjs` 增加
   worker `SOCKET(2,3,1)+SENDTO+RECVFROM` 的 SAB 级覆盖。
6. **文档**：`tools/ws-relay/PROTOCOL.md`、`docs/wasm-alpine-network-tools-plan.md`、
   `web/x64-alpine/README.md` 记下 x64 侧已接入，以及「合成 reply + 真实测量」
   的边界。

## 验收

- `node web/x64-alpine/tests/check-ping-node.mjs` PASS：`ping -c 1 127.0.0.1`
  有真实 `time=` 行（本地 relay 用宿主真实 `ping` 测量），`/icmp` 缺失时
  `EOPNOTSUPP` 且有明确输出，Ctrl+C 回提示符。
- `node tools/ws-relay/check-icmp.mjs` PASS（含新增 raw socket 用例）。
- `node --check` 所有改动的 JS；`node web/x64-alpine/tests/check-dns-tcp-node.mjs`
  PASS（含 bundle 一致性）；`check-tty-fit-node`/`check-shell-netfs-node`/
  `check-top-ifconfig-node` 不回归。
- 页面资产版本（若存在）同步 bump，`node tools/wasm-browser/build-x64-alpine.mjs`
  能干净产出 `web/dist`。
- 部署后人工：线上页面 `ping -c 1 127.0.0.1` 打印真实 RTT。

## 落地结果

- `tools/wasm-alpine-pages/browser/net-worker.js`：`CMD.SOCKET` 接受
  `(AF_INET, SOCK_RAW, IPPROTO_ICMP)`（proto 0 也当 ICMP），其它 raw 协议
  `-EPROTONOSUPPORT`；`SENDTO` 同步做一次 `/icmp` 探测并把带 IPv4 头的合成
  echo reply 排进队列；`RECV`/`RECVFROM` 有界等待后 `-EAGAIN`（绝不发明回包）；
  `POLL` 有回包 `POLLIN`、否则 `POLLOUT`；`CLOSE` 先摘 fd 再关该 host 的
  `/icmp` WebSocket。bundle 由 `node tools/wasm-alpine-pages/browser/build.mjs
  --net-worker-only` 重新生成，`web/x64-alpine/web/` 与 `web/alpine/` 两份
  逐字节一致。
- `web/x64-alpine/web/net-host.mjs`：`open()` 把 `SOCK_RAW` 交给
  `openRaw()`：只允许 `AF_INET + IPPROTO_ICMP`，且 `net.icmpEcho` 不存在时
  返回 `-EOPNOTSUPP`（宁可开不出 socket，也不给一个可能伪造回包的 fd）。
- `web/x64-alpine/web/adapter.mjs`：修掉 `sysRecvfrom`/`sysGetsockopt` 里
  两处越界的 `kernelMemory.buffer`（该绑定不在作用域内，`recvfrom` 带 peer
  sockaddr 时抛 `ReferenceError`，子进程 127 退出）。raw fd 本身不需要别的
  改动：`sysSocket` 只把 `SOCK_DGRAM` 当 control socket，`socketHost.has(fd)`
  已把它当真实 socket。
- 本地验收：`tools/ws-relay/check-icmp.mjs` 增加到 85 条断言（含 raw socket
  SAB 路径）；`web/x64-alpine/tests/check-ping-node.mjs` 改成真实 RTT 回归。
  实测 guest 输出：`64 bytes from 127.0.0.1: seq=0 ttl=64 time=42.000 ms`、
  `1 packets transmitted, 1 packets received`、退出码 0。

## 仍然缺的（本轮不做，已记录）

- **`ping -c N`（N>1）与不带 `-c` 的连续 ping 还不能连续发包**：BusyBox 的第
  2..N 个探测由 `setitimer(ITIMER_REAL)`/SIGALRM 的 handler 发出，而这个
  guest 的 lift 没有把 `setitimer(38)`/`alarm(37)` 转发给 adapter，canonical
  wasm ABI 也没有定时器信号引擎，所以只会发出一个 `sendto`，之后 `ping` 在
  socket 的 `-EAGAIN` 上循环打印 `recvfrom: Resource temporarily unavailable`。
  要补齐需要 kernel/ABI + x64lang lift 两侧的定时器信号实现，属于独立任务。
  本轮的验收范围是「一次真实探测 + 诚实的失败/Ctrl+C 行为」。
- `SIGINT` 打在正卡在 `recvfrom` 的 ping 子进程上时，guest 运行时会打印
  `x64lang: guest trap … reason 6 (misaligned SSE memory operand)` 并以 132
  退出，shell 仍能恢复。这是既有信号帧路径的问题（`sleep 100` + ^C 不触发），
  与本轮 socket 改动无关，单列跟进。

## 风险

- SAB 是同步 RPC：`sendto` 会阻塞到 `/icmp` 返回（≤ timeout + 2.5 s），和
  wasm32 的 `linux-host.mjs` 一致；adapter 的虚拟时间 poll 不能让 guest 自旋。
- relay 只做 IPv4 echo；IPv6 / `IPPROTO_ICMPV6` 继续 `EAFNOSUPPORT`。
- 公开入口有 Origin 白名单和 `limit_conn`：页面 Origin 必须仍是
  `https://c6lang.github.io`；relay 的 `/icmp` 只能 IPv4、且宿主需要 ICMP 出口。
- 部署靠 push `main` 触发 GitHub Actions；本 worktree 的职责到「合并 + 可构建」
  为止，线上验证要等部署完成。