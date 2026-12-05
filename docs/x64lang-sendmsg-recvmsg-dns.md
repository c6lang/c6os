# Hostname resolution in the x64-alpine guest: sendmsg(46)/recvmsg(47)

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

线上 guest `web/x64-alpine/build/busybox-sh-uya.wasm`
（sha256 `d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08`，
11,058,873 B）由下面这条命令产生（2026-12-05 signal-engine 那一轮的配方）：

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

## 验收

1. 用未改动的 `dd4a2f31` 运行时 + `--split auto` 重建 → sha256 必须仍是
   `d30b3f46…`（证明基线与线上产物逐字节一致；见 §可复现性）。
2. 打补丁重建 → 新 sha；`node web/x64-alpine/tests/check-ping-node.mjs`
   （用 `GUEST=<new wasm>`）里 DNS 有答案的用例从"bounded diagnostic"
   改为断言真实解析：`PING qq.com (1.2.3.4)` + 一条真实 reply 行 + 退出码 0。
   还能用 `--case pingOneRelay` 单跑一条。
3. 没有 DNS 答案的用例（SERVFAIL / 静默 relay / 无 relay）仍然 ≤ 10 s
   返回诚实的 `bad address`，绝不伪造应答。
4. 回归：`check-dns-tcp-node.mjs`、`check-shell-netfs-node.mjs`、
   `check-full-applets-node.mjs`、`check-top-ifconfig-node.mjs`、
   `check-bind-node.mjs`、`check-signal-node.mjs`（运行时改了信号可中断表）、
   `smoke-shell-agent-node.mjs`。
5. 部署后线上 `ping qq.com` 拿到真实 RTT；`nslookup qq.com` 同样走通。
   （`web/x64-alpine/tests/check-dns-tcp-live.mjs` 的 step D 断言
   `wget -O- http://example.com/` 不含 `bad address`，现在才有条件变绿。）

## 风险 / 边界

- 运行时静态 bounce buffer 会增长数据段；必须确认 guest 仍能启动且
  soft-MMU 布局不变（第 4 项回归覆盖）。
- 只修 BusyBox guest；`uya-agent-tui.wasm.gz` 没重建，它的 46/47 仍是
  `-ENOSYS`（agent 自己不走 libc 解析器）。
- `abi/wasm-linux` 对 46/47 的拒绝保持原样（adapter 仍不实现它们），
  文档/注释要同步说明"运行时已 marshalling，所以不经过此入口"。
