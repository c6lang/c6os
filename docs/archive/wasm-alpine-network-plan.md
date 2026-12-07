> **已归档（2026-12-07）**：本文件描述的是wasm Alpine N0 网络打通设计，现行文档是 [web/alpine/README.md](../../web/alpine/README.md)。

# wasm Alpine 网络打通设计（N0）

> 目标：让 wasm32-linux Alpine TTY 有**真实网络**，不是页面伪造、不是 x86 模拟器。
> 第一优先是浏览器（GitHub Pages）里的 guest TCP + DNS + `wget` HTTP/HTTPS；
> 本地验收也全部走浏览器里的真实 guest（headless Chromium + 本地 relay/HTTP/
> HTTPS/DoH server），不依赖公网。

## 1. 现状（本轮结束时的真实状态）

- `tools/wasm-linux/linux-host.mjs` 已实现 AF_UNIX `socketpair` 和 AF_INET
  **UDP loopback**；没有注入 `options.net` 时：
  - 非 loopback 路由、TCP client、DNS、`sendmsg/recvmsg`、socket options 仍然
    不存在，`SOCK_STREAM`/`listen`/`accept` 返回诚实的错误，不伪造成功；
  - 单进程 `busybox.wasm` 仍只 import `linux.syscall` / `linux.get_thread_area`。
- `options.net`（同步 NetBridge）是本轮唯一的外部网络注入点：
  - 浏览器：`entry-worker` 起嵌套 `net-worker.js`，它持有 WebSocket relay 和
    DoH `fetch`；guest 阻塞在 `Atomics.wait`，异步网络在另一个 Worker 完成；
  - Node：**没有实现**原生 `node:net`/`node:dgram`/`node:dns` backend，
    `options.net` 只是接口预留。裸 Node 跑 guest 时 TCP/DNS 会得到干净的错误，
    没有内建解析器，也没有伪造答案。
- 浏览器页面已能真实工作：`nslookup` 走 DoH，`nc` 走 relay，
  `wget -O- http(s)://...` 由 BusyBox 自己完成 TCP/HTTP/TLS。
- 浏览器里的**主机名**路径也已真实验收（不再有 limitation）：
  `getaddrinfo("wget.wasm.test")` → musl resolver → guest 虚拟 UDP:53 →
  net-worker DoH → relay TCP → guest 内 TLS，HTTPS server 收到 SNI
  `wget.wasm.test`。此前 `getaddrinfo` 失败的根因是宿主 `SOCK_CLOEXEC`
  常量多写了一个 0（musl wasm32 是 `02000000`，不是 `0o20000000`）；
  `nslookup` 用普通 `SOCK_DGRAM`，正好掩盖了这个错误，而 resolver 用
  `SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK` 才会暴露。
- BusyBox 1.38 已编译 `wget` + 内部 TLS（`CONFIG_FEATURE_WGET_HTTPS` →
  `CONFIG_TLS`），镜像有 `/bin/wget`。内部 TLS **不校验证书链**，这是明确写出的
  安全边界，不是“安全 TLS 客户端”。
- 镜像和设备：`/dev/urandom`（及 `/dev/random`）由 VFS 提供真实宿主随机数
  （Node `crypto.randomBytes`；浏览器 build 把 `node:crypto` 别名到
  `crypto-shim.mjs`，底层是 Web Crypto），`/dev/null` 是真实 EOF/丢弃语义。
  镜像里只有空占位文件，VFS 按路径特判，不存在静态“随机”字节。

## 2. 目标架构（已落地部分标 ✅）

```text
guest wasm (busybox wget / nc / nslookup)
  │  linux.syscall: 198 socket, 203 connect, 206/207 sendto/recvfrom,
  │                 210 shutdown, 211/212 msg, 53 socketpair(AF_UNIX)
  ▼
linux-host.mjs  NetBridge (synchronous, 只认 options.net)
  ├─ 无 options.net：AF_INET UDP loopback 模型；TCP/DNS 诚实报错
  ├─ Node：未实现（options.net 只是注入点）        ← 本轮不做
  └─ Browser ✅: SAB RPC -> nested net-worker
        ├─ WebSocket relay (raw TCP bytes, TLS stays end-to-end in guest)
        └─ DoH fetch (A/AAAA) -> DNS wire answer for guest UDP:53
```

### 2.1 NetBridge 接口

`linux-host.mjs` 只认一个可选 `options.net` 对象；未提供时保留现有
AF_INET UDP loopback，保证单进程测试不退化。

```text
socket(domain, type, protocol) -> fd | -errno
bind(fd, sockaddr) / connect(fd, sockaddr)
send(fd, bytes) / recv(fd, len) -> { n, bytes, eof }
sendto(fd, bytes, sockaddr) / recvfrom(fd, len) -> { n, bytes, addr }
getsockname/getsockpeername/setsockopt/getsockopt/shutdown
poll(fd, events, timeoutMs) -> revents
close(fd)
```

浏览器侧使用 `net-worker.js` 的 `CMD`/SAB 布局（`SOCKET`、`CONNECT`、`SEND`、
`RECV`、`POLL`、`STATS`），在 Alpine 页里作为独立的 `alpine-net-worker` 启动；
`entry-worker` 只负责把 SAB 和 relay 配置传给它。

**只做客户端**：relay 和 bridge 都只有 `connect`，没有 `listen/accept`。guest
里的 `nc -l` 不可用（`CONFIG_NC_SERVER` 故意关闭），`listen/accept` 返回
`EOPNOTSUPP`，不会假装成功。

### 2.2 DNS

- Guest `/etc/resolv.conf` 写 `nameserver 127.0.0.1`；
- 浏览器 ✅：net-worker 拦截 UDP:53，用 DoH JSON（默认 Cloudflare，可
  `?doh=` 覆盖或置空禁用）解析，按 DNS wire 返回 A/AAAA；不伪造未解析的名字。
- 浏览器 ✅ 主机名链路（必需验收，不是 limitation）：`getaddrinfo()` →
  musl resolver → guest 虚拟 UDP:53 → net-worker DoH → relay TCP → guest 内
  TLS，HTTPS server 收到的 SNI 就是被解析的域名。checker 断言 DoH 端点确实
  被查询该名字（至少一条 A 查询）、HTTPS 请求的 `servername` 等于该名字。
  此前的失败根因是宿主 `SOCK_CLOEXEC` 常量写错（`0o20000000`，musl wasm32
  实际是 `02000000`），resolver 的 `SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK`
  因此被当成非 DGRAM 而返回 `ESOCKTNOSUPPORT`；`nslookup` 用普通
  `SOCK_DGRAM`，把这个错误掩盖了。宿主已修正并加注释。
- Node ❌：没有内建解析器；只有调用方注入 `options.net` 才会应答 UDP:53。
  任何文档/注释都不得声称 Node 宿主“自带 resolver”。
- 解析失败返回真实 NXDOMAIN/SERVFAIL；不把失败伪装成 0.0.0.0。

### 2.3 TLS / wget

- BusyBox 打开 `CONFIG_WGET`、`CONFIG_FEATURE_WGET_HTTPS`、`CONFIG_TLS`、
  `CONFIG_LONG_OPTS`、`CONFIG_FEATURE_WGET_LONG_OPTIONS`、
  `CONFIG_FEATURE_WGET_TIMEOUT`、`CONFIG_FEATURE_WGET_AUTHENTICATION`、
  `CONFIG_FEATURE_WGET_STATUSBAR`、`CONFIG_SHOW_USAGE`；镜像自动生成
  `/bin/wget -> busybox`。
- 内部 TLS 只提供加密/签名，**不校验证书**；页面、README 和 checker 都写明
  “HTTPS 可用但不做 CA 校验，不能当安全客户端”，并保留 BusyBox 自己打印的
  `note: TLS certificate validation not implemented`。
- 该 BusyBox 是 MMU 构建（`CONFIG_NOMMU` 关闭），HTTPS 由 `xfork()` 出的子进程
  在 guest 内跑 TLS，因此只能使用 **`sh-async.wasm`（镜像的 `/bin/busybox`）**；
  单进程 `busybox.wasm` 的 fork stub 会 ENOSYS。
  `CONFIG_SSL_CLIENT` 是 NOMMU 路径，本构建不编译，也不需要。
- TLS 的随机数来自 `/dev/urandom`（不是 `getrandom` 系统调用）；VFS 的
  `read()` 每次都调用宿主 `crypto.randomBytes`，没有静态字节、没有缓存。
- HTTP 端到端是**明文**（relay 只转发字节，能看到 Host/路径/内容）；
  HTTPS 的密文端到端止于 guest 与目标站，relay 只看到 TLS 记录。
- `CONFIG_SHOW_USAGE` 只影响 `--help` 是否有 usage 文本；BusyBox 1.38 的
  `wget` 帮助不会列出 `http://`/`https://`，协议能力用运行时行为验收。
- 验收顺序：`http://127.0.0.1`（relay + 明文）→ `https://127.0.0.1`
  （guest 内 TLS，本地自签证书，测试时用 openssl 生成、不入库）→
  `https://wget.wasm.test`（DoH 解析 + SNI + guest 内 TLS）。三项都是必需
  断言；若内部 TLS 握手失败，如实报告，不伪造 HTML。
- DoH 主机名的成功线：`getaddrinfo` → musl resolver → guest 虚拟 UDP:53 →
  DoH → relay TCP → guest 内 TLS；checker 同时验证 DoH 端点被查询该名字
  （A 记录）和 HTTPS server 收到 SNI。仍**不**声称证书校验。

### 2.4 Relay 配置

- 浏览器页面的默认 relay 来自**构建期 `config.js`**：
  `window.__B3_DEFAULTS__.relayUrl` 由 `PAGES_RELAY_URL` 生成，Pages 工作流里
  是 `https://relay.ersunfu.cn/public`。它只是公开 URL，**不是 secret**；
  `config.js` 不允许出现 API key/token 字段（live checker 会检查）。
- 优先级：显式 `?relay=ws(s)://...` > 页面 localStorage 保存的 relay >
  `config.js` 默认值。显式空的 `?relay=` 会**关闭**本次加载的外部网络，
  不会回退到保存值或默认值。页面把 `https://` 归一化为 `wss://`（`http://`
  → `ws://`，其他 scheme 原样保留以便报干净的非法 URL 错误），net-worker
  再对每次连接追加 `/connect?host=...&port=...`，并去掉 base 尾部的 `/`。
- 本地验收产物的 `web/config.js` 是空 stub（没有默认 relay），所以本地/
  离线路径仍然**默认关闭外部网络**；`check-browser-net.mjs` /
  `check-browser-wget.mjs` 自己起 `ws://127.0.0.1:PORT` 的
  `tools/ws-relay/relay-server.mjs`，不依赖公网。
- 线上验收用已部署的 `wss://relay.ersunfu.cn/public`；live checker 读取
  `/config.js` 并断言 `status.netBridge.relay` 以该公开前缀开头
  （允许尾斜杠差异，页面已把 https 归一化成 wss）。
- relay 只转发字节，不做 TLS 终止；域名/端口/字节数对 relay 可见。
- 页面源码和 `config.js` 都不内置 secret；自定义 relay 只是本地配置，
  不会进入仓库。

## 3. 里程碑与验收

### N1（Node 原生网络）— 未实现

- 计划：AF_INET TCP client/server、connect/accept、send/recv、EOF/错误码；
  DNS 虚拟 UDP:53；ppoll 就绪。`options.net` 是预留注入点。
- 现状：不做；Node 裸跑仍只有 UDP loopback，TCP/DNS 诚实报错。
- 验收（未来）：guest socket fixture 对本地 TCP echo；`wget -O-` 访问本地
  HTTP server。

### N2（BusyBox wget/TLS）✅

- `busybox --list` 含 `wget`（46 个 applet）；镜像 `/bin/wget` 存在；
- HTTP 200、HTTPS 200 的真实响应体；TLS 不校验证书的安全说明；
- `/dev/urandom` 真实随机数（`check-devrandom.mjs` 两次 16 字节读取都非零且不同）。

### N3（浏览器 relay）✅

- Alpine 页启动嵌套 net-worker，relay 可配置；
- headless + 本地 relay + 本地 HTTP server：guest `wget` 返回真实 body；
- 本地 HTTPS server（自签证书）：guest 内部 TLS 完成真实握手并返回 body；
- DoH 主机名是**必需**断言：`getaddrinfo` → musl resolver → 虚拟 UDP:53 →
  DoH → relay TCP → 内部 TLS 全链路；DoH 端点被查询该名字（A 记录）、HTTPS
  server 收到 SNI；失败即失败，不再降级成 LIMIT；
- relay 断开/无配置时 `wget`/`nc` 明确报错，不静默挂起。
- checker：`check-browser-net.mjs`（nc + nslookup + 无 relay 失败）、
  `check-browser-wget.mjs`（wget HTTP + HTTPS + DoH 主机名 + TLS note +
  无 relay 失败）。

### N4（GitHub Pages 线上）— 验收已接入，部署后实跑

- 部署后 `check-pages-alpine-live` 读取 `/config.js`，断言公开 `relayUrl`
  存在、可解析、没有 key/token 字段，并断言线上 `status.netBridge.relay`
  以 `wss://relay.ersunfu.cn/public` 开头（页面把 https 归一化为 wss，
  允许尾斜杠差异），等待上限 30 s。
- 执行真实外部 HTTPS：guest 里运行
  `wget -T 30 -q -O - https://example.com/`，必须由真实公开 relay 取回含
  `Example Domain` 的 body，并且该命令窗口内没有 `bad address` /
  `can't connect` / `connection refused`；等待 body + 提示符上限约 90 s。
- 线上 relay 使用 `wss://`；验收输出真实命令回显、body 和 guest transcript
  尾部；`PASS: live GitHub Pages Alpine TTY` 只代表该次真实部署验收通过。
- 文档写清 relay 依赖、TLS 不校验证书、官方 x86_64 包仍不可用。
- 本文档不预先声明线上 PASS；live checker 必须在部署完成后实际运行。

## 4. 非目标（本轮不做）

- Node 原生 TCP/UDP/DNS backend（`options.net` 只是注入点，本轮没有实现）。
- 浏览器原生 UDP 任意目标（只做 DoH 的 UDP:53；UDP loopback 保留）。
- relay/bridge 的 server 侧：没有 `listen/accept`，不能当服务端。
- 官方 Alpine x86_64 包/apk 官方仓库（架构不匹配，不是网络问题）。
- TLS 证书链校验/客户端证书（BusyBox 内部 TLS 的限制）。
- `sendmsg/recvmsg` 全量 ancillary data、IPv6、socket 全部 options。
- 把 relay 打进 GitHub Pages（静态托管不能跑 TCP 中继）。

## 5. 风险

1. **Relay 可用性/滥用**：公开 relay 是出口边界；限流、Origin 白名单、
   不内置 token。页面只通过构建期 `config.js` 带一个公开 relay URL
   （不是 secret），`?relay=` 可覆盖或显式关闭；没有 relay 时网络必须显式失败。
2. **TLS 语义**：BusyBox 内部 TLS 不校验证书，且只支持有限 cipher/版本；
   不能被宣传成安全 HTTPS。
3. **同步 syscall 与异步网络**：浏览器 Worker 阻塞在 SAB，网络必须在嵌套
   Worker 里异步完成；所有等待都要有超时/断开处理，不能永久卡死。
4. **DNS 差异**：DoH 只解析 A/AAAA；CNAME/搜索域/其他记录类型要明确边界。
   guest 的 musl resolver 路径（`getaddrinfo`）与 BusyBox 自带 resolver
   （`nslookup`）不是同一条链路，但两条都已真实验收。`getaddrinfo` 曾经的
   失败根因是宿主 `SOCK_CLOEXEC` 常量写错（多一个 0），使 resolver 的
   `SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK` 被误判为非 DGRAM；`nslookup` 用
   普通 `SOCK_DGRAM`，所以掩盖了它。宿主已修正，并用 DoH 主机名 checker
   把这条链路固定成必需断言。
5. **CORS/混合内容**：HTTPS 页面只能连 `wss://` relay；DoH 端点必须 CORS 友好。
6. **包管理器期望**：网络打通不等于能装官方 Alpine 包；页面必须继续写明。
