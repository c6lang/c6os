# Hostname resolution in the x64-alpine guest: sendmsg(46)/recvmsg(47)

状态：**已实现，已建产物，已用 Node harness 验收（2026-12-05）**。

- 运行时补丁：`tools/x64lang/patches/msg-sendmsg-recvmsg.patch`（只改
  `wasm/x64_runtime.c`）。
- 页面 guest：`web/x64-alpine/build/busybox-sh-uya.wasm`
  **11,060,056 B，sha256
  `5abdf9fc207da1f0bf7e508fd3708d5d6d564184ec2b32dde39c09daf82fa189`**。
  在那之上又叠加了 `tools/x64lang/patches/sigframe-rsp-parity.patch`
  （`rt_sigframe` 的 `%rsp` 对齐修复，与本 DNS 补丁正交，见
  `docs/c6os-wasm-ping-raw-socket.md`），**当前仓库产物是
  `fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1`
  （11,345,262 B，flat + `--preempt`，无 asyncify）**；本文的 DNS 行为在
  asyncify 时代的 `3ac7e279…`（11,060,056 B）和新产物上重跑都成立
  （`check-ping-node.mjs` 13/13、`check-dns-tcp-node.mjs` 114 断言、
  `check-shell-netfs-node.mjs`、`smoke-pipe2-node.mjs`、
  `tests/x4d/test-x4d.mjs` 全部 PASS）。
- 可复现性（实测）：基线运行时 sha256 `dd4a2f31…` 打上本补丁后与出货运行时源
  逐字节一致（`ae03016b2b7cd1ef3510b2212c6da4e481ae9481e996784bf065c74f6cde5000`，
  209,505 B）；用该源按下面的配方重建，`x64_runtime` 目标文件 cache 按内容命中，
  产物 sha256 与仓库里的页面 guest 逐字节相同。
- 验收见文末「验收结果（已跑）」。下面 §症状 / §根因 / §修法 保留当时的分析，
  作为这次改动的依据；其中「47 会被 adapter/内核拒掉所以只能靠 watchdog 收场」
  的描述已是历史，现行分层见 §修法 和 `web/x64-alpine/web/adapter.mjs` 里的注释。

## 症状

线上页面 `https://c6lang.github.io/c6os/`（x64 c6os-wasm 内核 + lift 过的
Alpine BusyBox）：

```
# ping qq.com
ping: bad address 'qq.com'
```

`ifconfig` 只有 `lo`（正常：guest 没有真网卡，所有流量走 relay 隧道），
`cat /etc/resolv.conf` 有 `nameserver 127.0.0.1`（页面在 VFS 里合成），
`nc 1.1.1.1 80` 能拿到真实 HTTP 应答，`ping 127.0.0.1` / `ping 8.8.8.8`
（纯数字，不查 DNS）走 `SOCK_RAW/IPPROTO_ICMP` → relay `/icmp` 能出真实
`time=`。**唯一断点是名字解析。**

## 根因（都已按证据核对）

1. BusyBox `ping` 对主机名先做 `getaddrinfo()`；任何解析失败都打印
   `bad address '<host>'`（libbb `xhost_and_af2sockaddr`），所以这条信息
   不代表 ICMP 坏了。
2. guest 的 libc 是 musl。`nm` 显示 `__res_msend` / `__res_msend_rc`
   存在（`/tmp/guest-tty/bb/busybox_unstripped`）；反汇编
   `__res_msend_rc` 的调用点里有 **`recvmsg` 2 处、`sendmsg` 2 处**
   （另有 `sendto`/`setsockopt`/`socket`/`poll`；整个静态二进制里
   `sendmsg` 共 3 处，第 3 处在不可达的 `__nscd_query`，其余 applet
   一概不碰 46/47）。解析器读应答走 `recvmsg(2)`，不是 `recvfrom(2)`。
   细节：UDP 路径 `recvmsg` 的 iovec 只有一条、长度 **4800 B**
   （`0x12c0`，`name_from_dns` 传下来的答案缓冲），flags=0（socket 本身
   是 `SOCK_DGRAM|SOCK_NONBLOCK|SOCK_CLOEXEC`）；TCP 回退用 2 条 iovec
   （2 字节长度前缀 + 查询 ≤ 280 B）发送、2 条（2 + 4800）接收。
   musl 在 `recvmsg` 返回后会用**写回的 `msg_namelen`** 把来源地址与
   配置的 nameserver 做 `memcmp`，还会检查 `msg_flags & MSG_TRUNC`
   （触发 TCP 重试）—— 所以这两个字段必须如实写回。
3. lift 后的 guest 运行时（x64lang `wasm/x64_runtime.c`，编进
   `busybox-sh-uya.wasm`）的 `x64_syscall_dispatch()` 在
   `X64_LINUX_ABI` 分支里只转发了 `socket(41)`/`connect(42)`/
   `sendto(44)`/`recvfrom(45)`/`setsockopt(54)`/`getsockopt(55)`，**没有
   46/47**，`default:` 直接 `-ENOSYS` —— 于是 `recvmsg` 连那条
   `linux.syscall` import 都到不了。
4. 顺带：`abi/wasm-linux/wasm_linux_abi.c6` 的 `lx_reject_nr()` 也明确
   拒绝 46/47（规范入口没有 x86-64 `msghdr`/`iovec` 的跨内存拷贝语义）。
   但页面这条路径根本不经过它：adapter 自己处理 44/45，且 46/47 在
   guest 运行时就被拒了。
5. 结果链：DNS 查询其实发了、net worker 也真的用 relay 的 DNS-over-TCP
   （`/connect` 到 8.8.8.8:53）或 DoH 拿到了答案并回了 UDP:53，但
   `recvmsg` 返回 `-ENOSYS`。musl 的解析循环对负返回值**不区分 errno**
   （`js` 直接继续下一轮），所以代价是整段重试预算，最后只能靠
   `CLOCK_MONOTONIC` 超时退出（adapter 的 poll spin watchdog 用虚拟时钟
   把它推到截止点），`EAI_AGAIN` → BusyBox 打印 `bad address`。
   实测（Node harness，`--case pingOneRelay`，relay 确实回了 DNS）：
   adapter 计数 `socket=1 bind=1 sendto=2 poll=43`、**`recvfrom=0`**，
   guest 只有 `ping: bad address 'qq.com'` / `PRC=1`。

## 修法

**在 guest 运行时里实现 x86-64 `sendmsg(46)`/`recvmsg(47)`，内部转成已经
跑通的 `sendto(44)`/`recvfrom(45)`。** adapter / wasm 内核 ABI 不动。

理由：`msghdr`→`iovec[]` 的每个 `iov_base` 都是 *guest 虚拟地址*，只有
guest 运行时（它持有软 MMU）能翻译；adapter 只看到宿主线性内存，拿不到
MMU 表。这也正是 `abi/wasm-linux` 拒绝 46/47 的原因。运行时做
gather/scatter 之后，跨内存那一层继续复用 adapter 已经验证过的 44/45 路径
（`sysSendto`/`sysRecvfrom` 的 guest→kernel scratch 拷贝）。

实现要点（`wasm/x64_runtime.c`，`#ifdef X64_LINUX_ABI` 分支）：

- x86-64 `struct msghdr` 56 B：`msg_name(u64) @0`、`msg_namelen(u32) @8`、
  `msg_iov(u64) @16`、`msg_iovlen(u64) @24`、`msg_control(u64) @32`、
  `msg_controllen(u64) @40`、`msg_flags(i32) @48`；`struct iovec` 16 B：
  `base @0`、`len @8`。
- `sendmsg`：校验 `msg`（56 B）与每个 iovec（`x64_check_range`），
  `msg_controllen != 0` → `-EOPNOTSUPP`（本 ABI 不传 ancillary），
  `iovlen <= 1024`，总长 ≤ 上限缓冲，按序 gather 到运行时静态 bounce
  buffer，再按 `sendto` 的既有规则翻译 `msg_name` 后调
  `__x64_linux_syscall(44, ...)`；返回内核的字节数/`-errno`。
- `recvmsg`：按 iovec 总长调 `recvfrom` 到 bounce buffer（`msg_name`
  有则用 scratch sockaddr 取来源），成功后 scatter 进各 iovec，写回
  `msg_namelen`（截断到调用者给的长度）、`msg_flags = 0`、
  `msg_controllen = 0`；没有 ancillary 数据就诚实地报告"没有"。
- 在 `x64_syscall_dispatch()` 的 `X64_LINUX_ABI` 分支注册 46/47；把 46
  加进 `x64_sig_interruptible()`（47 已在表里）。
- 上限（bounce buffer 8 KiB，实测最大需求 4800 B + TCP 的 2+4800）：
  `sendmsg` 超限返回 `-EMSGSIZE`（绝不静默拆分 UDP 数据报）；`recvmsg`
  超限则截断到缓冲上限并置 `MSG_TRUNC`（如实报告截断，而不是编造完整
  读取）。本镜像里只有 musl 解析器用这两个号，所以该边界对其它 applet
  没有影响；这是记录在案的边界。

## 产物与可复现性

**打补丁前**的线上 guest `web/x64-alpine/build/busybox-sh-uya.wasm`
（sha256 `d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08`，
11,058,873 B）由下面这条命令产生（2026-12-05 signal-engine 那一轮的配方）。
**打上本补丁后**同一个配方得到 11,060,056 B、
`5abdf9fc207da1f0bf7e508fd3708d5d6d564184ec2b32dde39c09daf82fa189`
（= 现在仓库里的页面 guest；只差 `x64_runtime.c` 这一处，IR 目标文件按内容
cache 命中，实测 303.6 s）：

> **已过时（2026-12-05）**：下面这条 `--asyncify` 构建命令属于 asyncify 时代
> 的 guest；出厂件现在是 flat + `--preempt`，命令与产物钉在
> `docs/PROVENANCE.md`（`--split 0`、无 `--asyncify`）。本节保留是为了记录
> 当时为什么必须 `--split auto`、以及 DNS 修复本身的两处 runtime 改动。

```
sh tools/x64lang/build-guest-fast.sh \
  --ir /tmp/guest-tty/busybox-tty-layout.ll \
  --out busybox-sh-uya.wasm --opt Oz --split auto --jobs 8 \
  --runtime-dir <tree>/wasm --asyncify --cache-dir <cache>
```

IR sha256 `2563d1f825351f1359328b0723879c86…`（102.6 MB）。运行时改动只在
`wasm/x64_runtime.c`，所以 IR 的 `-Oz` 目标文件按内容缓存命中，重建耗时
≈ 5 分钟（post-opt 24 s + asyncify 260 s）。

注意 `--split auto` 不是装饰：脚本的 cache SALT 由**解析前**的 split 字符串
算出（`auto` 对 102.6 MB 的 IR 解析成 0，日志里因此打印 `split=0`）。
`salt = sha256("Deepin clang version 19.1.4 (1)|Oz|-DX64_LINUX_ABI=1
-DX64_SOFT_MMU=1 -DX64_ENABLE_FORK=1|shell|auto")[:16] = 73d1bf1accdf1080`
正是 `/tmp/sig/cache` 里那批目标文件的后缀。写成 `--split 0` 会换 SALT、
IR 目标文件缓存不命中、重新编译一遍 IR，产物字节不同（实测
`145b4f83…`）——功能等价但不是线上那一个二进制。要做"只差运行时补丁"
的可复现构建，必须用 `--split auto`。

**已实测（2026-12-05）**：用 `--runtime-dir /tmp/sig-verify/base/x64lang/wasm`
（即 `dd4a2f31` 那个源）+ 上面的命令重建，三个目标文件全 cache HIT，
301.8 s 得到 `d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08`
——与线上产物逐字节一致。所以"只差运行时补丁"的构建是成立的。

运行时补丁作为增量 diff 进入仓库：
`tools/x64lang/patches/msg-sendmsg-recvmsg.patch`（基线 = 线上那个运行时源
`wasm/x64_runtime.c`，sha256 `dd4a2f31ffb41b5072ee0e71fe8a5272…`，
198,216 B，即 `/tmp/x64lang-pad` + `signal-engine.patch` 之后的版本；
`/tmp/sig-verify/base/x64lang/wasm/x64_runtime.c` 与它逐字节一致）。

> 溯源提醒：同机的 `/tmp/sig/rt/wasm/x64_runtime.c`（179,263 B，
> sha `92655c6d…`）是**另一个更早的运行时变体**，不是线上 guest 的源。
> 拿它做基线会得到一个"修好 DNS 但其它运行时行为也变了"的二进制，
> 所以打补丁前先核对 sha。

## 验收（已跑，2026-12-05）

1. ~~用未改动的 `dd4a2f31` 运行时 + `--split auto` 重建 → `d30b3f46…`~~（上一轮
   已做，见 §可复现性）。本轮改用**打补丁后**的运行时源（`ae03016b…`，= 基线 +
   本补丁，逐字节核对过）重建 → **`5abdf9fc207da1f0bf7e508fd3708d5d6d564184ec2b32dde39c09daf82fa189`，
   11,060,056 B**，与仓库里的页面 guest 逐字节一致，`x64_runtime` 目标文件
   cache HIT（说明"只差运行时补丁"成立）。
2. `GUEST=web/x64-alpine/build/busybox-sh-uya.wasm node
   web/x64-alpine/tests/check-ping-node.mjs` → **PASS**（13 个 case 全绿）。
   DNS 有答案的用例现在断言真实解析 + 真实测量：
   `ping -c 1 qq.com` 的 harness 记录是
   `relay answered [{"name":"qq.com","qtype":1,"qclass":1,"host":"127.0.0.1","port":53}]`
   `with A 1.2.3.4; guest probed 1 address(es) ["1.2.3.4"] -> PRC=0`，
   guest 输出 `PING qq.com (1.2.3.4): 56 data bytes` +
   `64 bytes from 127.0.0.1: seq=0 ttl=64 time=<n> ms` +
   `1 packets transmitted, 1 packets received, 0% packet loss`。
   单跑一条：`--case pingOneRelay`。
3. 没有 DNS 答案的用例（SERVFAIL / 静默 relay / 挂住的 poll / 无 relay）实测
   0.45–5.5 s 返回诚实的 `bad address`（`PRC=1`），绝不伪造应答；harness 同时
   断言这些 case 的 relay 侧确实"答了但 rcode=2 / 一条都没答 / 根本没装 relay"，
   且 ICMP 探测数为 0。
4. 回归：`check-dns-tcp-node.mjs` **PASS**（114 断言，3.1 s）、
   `check-shell-netfs-node.mjs` **PASS**（`/etc/resolv.conf`、`curl` 包装、
   `curl --version` 等）。
5. 部署后线上 `ping qq.com` 拿到真实 RTT、`nslookup qq.com` 走通：**本轮未验证**
   （没有部署动作；`check-dns-tcp-live.mjs` 需要真实 relay）。

## 风险 / 边界

- 运行时静态 bounce buffer 会增长数据段；必须确认 guest 仍能启动且
  soft-MMU 布局不变（第 4 项回归覆盖）。
- 只修 BusyBox guest；`uya-agent-tui.wasm.gz` 没重建，它的 46/47 仍是
  `-ENOSYS`（agent 自己不走 libc 解析器）。
- `abi/wasm-linux` 对 46/47 的拒绝保持原样（adapter 仍不实现它们）：
  注释已同步说明"运行时已 marshalling，所以不经过此入口"
  （`abi/wasm-linux/wasm_linux_abi.c6` 的 `lx_reject_nr()`、
  `web/x64-alpine/web/adapter.mjs` 的 poll watchdog 注释）。
- 名字解析通了以后，`ping qq.com` 会真的进入 raw ICMP 路径（以前在 DNS 就
  结束了）。由此暴露出两个**既有**缺口，与本补丁无关但会在这条命令上看到：
  `setitimer/SIGALRM` 未转发（`ping -c N>1` 只发一个探测）、SIGINT 帧的
  `%rsp` 奇偶性（`reason 6 (misaligned SSE memory operand)` @ `0x104cd38`）。
  见 `docs/c6os-wasm-ping-raw-socket.md`「仍然缺的」。
