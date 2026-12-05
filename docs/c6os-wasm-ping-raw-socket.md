# c6os-wasm 的 ping：AF_INET/SOCK_RAW 经深圳 relay `/icmp`

## 现状（本次实测，2026-12-05）

- **连续 ping 已修好（本轮）**：`ping -c 3 qq.com` 实测发出三个真实探测、
  三行 reply、`3 packets transmitted, 3 packets received`、退出码 0；不带
  `-c` 的 `ping qq.com` 每秒一个探测直到 `^C`，`^C` 后打印真实统计、
  `PRC=0`，中间**不再有** `recvfrom: Resource temporarily unavailable`。
  原理与实测数字见下面「落地结果」与「曾经缺的两条」。
- 深圳 relay 已经部署 `/public/icmp`：用页面 Origin
  `https://c6lang.github.io` 做 WSS 握手得到 `101`，发一帧 echo 拿回
  `{"type":"reply","ok":true,"rttMs":0.021,"ttl":64,"src":"127.0.0.1"}`。
  说明「真实测量 + 合成 echo reply」的服务端一侧可用，**不需要重新部署**。
- 仓库内 relay 端点本地验收 `node tools/ws-relay/check-icmp.mjs` → PASS
  （42 条断言，含 `ping-missing`/`no-answer`/`busy`/`1002` 等失败面）。
- **名字解析（DNS）已修好**（`docs/x64lang-sendmsg-recvmsg-dns.md`）：
  `ping -c 1 qq.com` 实测先解析出 relay zone 的 A 记录再发探测，输出
  `PING qq.com (1.2.3.4)` + 真实 reply 行 + `1 packets transmitted,
  1 packets received`、退出码 0；SERVFAIL / 静默 relay / 无 relay 仍是
  ≤ 6 s 的诚实 `bad address`（EAI_AGAIN）。所以本文下面「`ping` 只会失败」
  的说法只适用于 raw socket 那一段的历史。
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

  （开工前 `net-host.mjs` 的 `open()` 只接受 `SOCK_STREAM`/`SOCK_DGRAM`，
  `net-worker.js` 的 `CMD.SOCKET` 也是其它 type 直接 `-EAFNOSUPPORT`，guest
  的 `socket(AF_INET, SOCK_RAW, IPPROTO_ICMP)` 因此失败、`ping` 打印
  “can't create raw socket”；那一段已在下面「落地结果」修好。）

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

- `web/x64-alpine/web/adapter.mjs`（本轮）：按进程的 `ITIMER_REAL`
  （`_timerOf` / `_timerSet` / `_timerRemainingMs` / `_timerDisarm` /
  `_fireDueTimers`）+ `linux.syscall` 36/37/38 + `sysRecvfrom` 的
  EINTR 等待。`stats()` 新增 `timers:
  {armed,disarmed,fired,refused,dropped,interrupted}` 和每进程的
  `itimerReal`，测试据此证明「定时器真的响了」，而不是只看输出文字。
- `tools/wasm-linux/linux-host.mjs`（本轮）：asm-generic 数字
  `getitimer=102` / `setitimer=103`（musl 的 `alarm()` 就是
  `setitimer(ITIMER_REAL)`，asm-generic 没有 `__NR_alarm`），
  `fireDueTimers()` 挂在 `syscallImpl` 的 prelude——与 `^C` 同一个位置。
  该 sysroot 是 ILP32，`struct itimerval` 16 字节（32 位
  `tv_sec`/`tv_usec`，`it_value` 在 +8），实测 `busybox ping -c 3
  127.0.0.1` 发出 `seq=0,1,2` 三个探测、三行 reply、`3 packets transmitted,
  3 packets received`、退出 0；裸 ICMP 读取在有定时器时改为有界阻塞等待，
  到期返回 `-EINTR`（`tools/wasm-linux/check-net-tools.mjs` 仍 PASS）。
- `web/x64-alpine/tests/check-ping-node.mjs`（本轮）：用例 13 → 15
  （新增 `pingEchoThreeQQ`、`timerSemantics`）。`-c 2` / `-c 3` / 不带 `-c`
  三个用例都按严格契约断言（见下），`timerSemantics` 直接打
  `_guestDispatch`，46 条断言覆盖 `it_value`/`it_interval`/一次性/重复/
  合并/撤防/`alarm`/`old_value`/`-ENOSYS`/`-EINVAL`/`-EFAULT`/`execve` 撤防。

## 曾经缺的两条（都已修并落地）

- **`ping -c N`（N>1）与不带 `-c` 的连续 ping 不能连续发包——已修并落地
  （本轮）**：BusyBox 的 `sendping_tail()` 只把第 1 个探测内联发出，第 2..N
  个由 `setitimer(ITIMER_REAL)` 到期后的 `SIGALRM` handler 发出。原先
  `setitimer(38)`/`alarm(37)` 直接落进 `kernelCall` 的默认分支，musl 的定时器
  永远不响，于是 `ping` 在 `recvfrom` 的 `-EAGAIN` 上循环打印
  `recvfrom: Resource temporarily unavailable`。现在 adapter 有按进程的
  interval timer：

  | 号 | syscall | 行为 |
  |----|---------|------|
  | 38 | `setitimer` | 只支持 `ITIMER_REAL`(0)：`it_value>0` 装订、`it_value=0` 撤防、`it_interval` 到期后重复；`old_value` 回填「上一次剩余时间 + 间隔」；成功返回 0 |
  | 36 | `getitimer` | 回填 `it_interval` 与当前剩余时间（未装订则全 0） |
  | 37 | `alarm` | 等价于 `it_interval=0` 的 `setitimer`；返回上一次剩余的整秒（向上取整），`alarm(0)` 撤防 |
  | 1 / 2 | `ITIMER_VIRTUAL` / `ITIMER_PROF` | 诚实的 `-ENOSYS`（宿主没有按进程 CPU 时钟），并在日志里点名是哪个、为什么 |
  | 其它 | 任何其它 `which` | `-EINVAL`；空指针/越界指针 `-EFAULT` |

  语义：一次性（`it_interval=0`）只响一次并自动撤防；重复定时器从**到期
  时刻**重新起算（不是从宿主察觉的时刻），错过的多拍合并成一个待处理
  `SIGALRM`（标准信号不排队）；`fork` 的子进程从「未装订」开始（父进程保留
  自己的），`execve` 撤防，进程退出（`_releaseProcessKernelFds`）撤防。
  `SIGALRM(14)` 走的是**已有的信号引擎**：`_fireDueTimers()` 由
  `_checkInterrupt()` 调用，也就是 `^C` 用的同一批宿主 poll 点
  （`syscall` / `signal-take` / `signal-pending` / `idle`，外加 `recvfrom`
  的等待轮次），没有第二条投递路径；被打断的阻塞 `recvfrom` 按 POSIX 返回
  `-EINTR`；没有装订定时器时 `poll` 循环的行为完全不变（仍然有界等待 +
  `-EAGAIN`，不会退化成自旋）。

  实测（`node web/x64-alpine/tests/check-ping-node.mjs`，FakeRelay，本机）：

  ```
  # ping -c 3 qq.com
  PING qq.com (1.2.3.4): 56 data bytes
  64 bytes from 127.0.0.1: seq=0 ttl=64 time=2.000 ms
  64 bytes from 127.0.0.1: seq=1 ttl=64 time=1.000 ms
  64 bytes from 127.0.0.1: seq=2 ttl=64 time=1.000 ms

  --- qq.com ping statistics ---
  3 packets transmitted, 3 packets received, 0% packet loss
  round-trip min/avg/max = 1.000/1.333/2.000 ms
  # echo "PRC=$?"
  PRC=0
  ```

  `ping qq.com`（不带 `-c`）在 `^C` 之前实测发出 `seq=0..5` 共 6 个真实探测
  （每秒一个），`^C` 后打印真实统计、`PRC=0`；adapter 自己的计数是
  `armed=6 / fired=5 / interrupted=5`。反向证据：测试现在要求「`-c N` ⇒
  恰好 N 个不同 seq 的真实探测 + N 行 reply + `N packets transmitted,
  N packets received` + 退出 0」，且**任何**
  `recvfrom: Resource temporarily unavailable` 都算失败；旧的「一个探测之后
  EAGAIN 自旋」形状直接不通过。
- **`SIGINT` 打在卡在 `recvfrom` 的 ping 子进程上时 trap（`reason 6`,
  `0x104cd38`）——已修并落地**：
  `tools/x64lang/patches/sigframe-rsp-parity.patch` 改正了 `rt_sigframe` 的
  `%rsp` 对齐，页面 guest 随之重建为
  `3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`
  （11,060,056 B）：`^C` 现在打印真实统计、`PRC=0`、无
  `x64lang: guest trap`。下面是定位过程，保留作证据。
  1. **是哪条指令**：`0x104cd38` 落在 `vfprintf`
     （`/tmp/guest-tty/busybox-tty-lift.elf`，`nm` 0x104cd19..0x104ce78）里，
     是它的第一条 SSE spill
     `movaps %xmm0,0x10(%r8)`（`%r8 = lea 0x20(%rsp), …`），
     即要求此处 `%rsp % 16 == 0`，也就是 `vfprintf` 入口必须是 x86-64 ABI 的
     `%rsp % 16 == 8`；`vfprintf` 的调用者就是 BusyBox ping 的 SIGINT
     handler `print_stats_and_exit`（`nm` 0x10239ae：先
     `signal(SIGINT, SIG_DFL)` 再连打 3 个 `printf`），这解释了
     「`^C` 之后才炸、`sleep 100` + `^C` 不炸」（sleep 没有 handler，走默认
     处置）。
  2. **真实 Linux 的对照**：本机实测（`/tmp/fallout/align.c`、`align2.c`，
     裸汇编 handler 记录入口 `%rsp`）内核进入 handler 时
     `%rsp % 16 == 8`（多次 `raise()` 与被信号打断的循环都一致）。
  3. **运行时的错**：`wasm/x64_runtime.c` 的 `x64_sig_call_handler()` 用
     `frame = (rsp - X64_SF_SIZE) & ~(u64)15` 建 `rt_sigframe`，把 handler
     入口 `%rsp` 放到 16 字节对齐（`%16 == 0`）——比 ABI 少 8。于是 handler
     里的第一条 `movaps` 就 fault。这不是 guest 的真实缺陷（真 Linux 上同一
     条指令不会 fault），也不是本轮 socket/DNS 改动引入的；DNS 修好之前
     `ping qq.com` 在 `bad address` 就结束了，所以看不到。
  4. **修法（一行，已落地）**：
     ```c
     frame = ((s->gpr[X64_GPR_RSP] - X64_SF_SIZE) & ~(u64)15) - 8;
     ```
     即 pretcode 槽按「调用返回地址」落位：handler 入口 `%rsp % 16 == 8`；
     guest 自己 `rt_sigreturn` 的语义不变（restorer 的 `ret` 弹出 pretcode 后
     `%rsp - 8` 仍是 frame 基址，`x64_sig_sys_sigreturn()` 的
     `frame = rsp - 8` 正好对上）；`tools/x64lang/tests/signal-engine/` 的用例
     不依赖 frame 对齐（整帧是按偏移读写的），不受影响。
     它现在在 `tools/x64lang/patches/sigframe-rsp-parity.patch`：基线同
     `msg-sendmsg-recvmsg.patch`（`dd4a2f31…`），应用顺序「先 msg 再 sigframe」
     （hunk 落在 offset 265 行，只改 `x64_sig_call_handler()`），打完的运行时源
     `bb7dfc33…`。
  5. **落地与验证（2026-12-05）**：同一条 recipe（`--split auto` 让未受影响的
     object 全 cache HIT）三档产物逐字节可复现：
     - 无补丁基线 → `d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08`
       （11,058,873 B，与历史页面 guest 一致）；
     - 只打 msg → `5abdf9fc207da1f0bf7e508fd3708d5d6d564184ec2b32dde39c09daf82fa189`
       （11,060,056 B）；
     - msg + sigframe → **`3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`**
       （11,060,056 B）= 现在 `web/x64-alpine/build/busybox-sh-uya.wasm`。
     `GUEST=web/x64-alpine/build/busybox-sh-uya.wasm node
     web/x64-alpine/tests/check-ping-node.mjs` → **PASS 13/13**，原先 trap 的
     用例现在打印真实统计、`PRC=0`、无 trap：
     ```
     ^C
     --- qq.com ping statistics ---
     1 packets transmitted, 1 packets received, 0% packet loss
     round-trip min/avg/max = 2.000/2.000/2.000 ms
     ```
     回归：`check-dns-tcp-node.mjs`（114 断言）、`check-shell-netfs-node.mjs`、
     `smoke-pipe2-node.mjs`、`tests/x4d/test-x4d.mjs` 全部 PASS。
     `check-ping-node.mjs` 也随之收紧：`^C` 之后**必须**是真实统计块 +
     `PRC=0`，出现 `0x104cd38 reason 6` 的 trap 现在算失败（并在信息里点名
     `sigframe-rsp-parity.patch`），第三种表现同样失败。

## 风险

- SAB 是同步 RPC：`sendto` 会阻塞到 `/icmp` 返回（≤ timeout + 2.5 s），和
  wasm32 的 `linux-host.mjs` 一致；adapter 的虚拟时间 poll 不能让 guest 自旋。
- relay 只做 IPv4 echo；IPv6 / `IPPROTO_ICMPV6` 继续 `EAFNOSUPPORT`。
- 公开入口有 Origin 白名单和 `limit_conn`：页面 Origin 必须仍是
  `https://c6lang.github.io`；relay 的 `/icmp` 只能 IPv4、且宿主需要 ICMP 出口。
- 部署靠 push `main` 触发 GitHub Actions；本 worktree 的职责到「合并 + 可构建」
  为止，线上验证要等部署完成。