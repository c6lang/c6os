# wasm Alpine 网络打通设计（N0）

> 目标：让 wasm32-linux Alpine TTY 有**真实网络**，不是页面伪造、不是 x86 模拟器。
> 第一优先是浏览器（GitHub Pages）里的 guest TCP + DNS + `wget` HTTP/HTTPS；
> Node 宿主作为同一套实现的本地验收后端。

## 1. 现状

- `tools/wasm-linux/linux-host.mjs` 已实现 AF_UNIX `socketpair` 和 AF_INET
  **UDP loopback**（bind/connect/sendto/recvfrom/ppoll），但：
  - `SOCK_STREAM` 明确返回 `ESOCKTNOSUPPORT`；
  - 非 loopback 路由、TCP、DNS、`sendmsg/recvmsg`、socket options 缺失；
  - BusyBox 没有编译 `wget`，镜像也没有 `/etc/resolv.conf` 的真实解析链。
- 仓库已有 `tools/ws-relay/`（WebSocket↔TCP relay + DoH）和
  `web/net-worker.js`（浏览器侧异步网络 worker，供旧 c6os agent 使用）。
  浏览器不能直接开 TCP/UDP，必须复用这套 relay + DoH。
- BusyBox 1.38 自带内部 TLS（`CONFIG_FEATURE_WGET_HTTPS` → `CONFIG_TLS`），
  可让 `wget` 在不引入 OpenSSL 的情况下访问 HTTPS；它**不校验证书链**，
  这是要明确写出的安全边界，不是“安全 TLS 客户端”。

## 2. 目标架构

```text
guest wasm (busybox wget / socket test)
  │  linux.syscall: 198 socket, 200 bind, 201 listen, 202 accept,
  │                 203 connect, 204/205 name, 206/207 sendto/recvfrom,
  │                 208/209 sockopt, 210 shutdown, 211/212 msg
  ▼
linux-host.mjs  NetBridge (synchronous)
  ├─ Node: node:net / node:dgram / node:dns 原生 TCP/UDP/DNS
  └─ Browser: SAB RPC -> nested alpine-net-worker
        ├─ WebSocket relay (raw TCP bytes, TLS stays end-to-end in guest)
        └─ DoH fetch (A/AAAA) -> DNS wire answer for guest UDP:53
```

### 2.1 NetBridge 接口

`linux-host.mjs` 只认一个可选 `options.net` 对象；未提供时保留现有
AF_INET UDP loopback，保证单进程测试不退化。

```text
socket(domain, type, protocol) -> fd | -errno
bind(fd, sockaddr) / connect(fd, sockaddr)
listen(fd, backlog) / accept(fd) -> fd
send(fd, bytes) / recv(fd, len) -> { n, bytes, eof }
sendto(fd, bytes, sockaddr) / recvfrom(fd, len) -> { n, bytes, addr }
getsockname/getsockpeername/setsockopt/getsockopt/shutdown
poll(fd, events, timeoutMs) -> revents
close(fd)
```

浏览器侧使用现成 `web/net-worker.js` 的 `CMD`/SAB 布局（`SOCKET`、
`CONNECT`、`SEND`、`RECV`、`POLL`、`STATS`），在 Alpine 页里作为
`alpine-net-worker` 独立 Worker 启动；`entry-worker` 只负责把 SAB 和 relay
配置传给它。

### 2.2 DNS

- Guest `/etc/resolv.conf` 写 `nameserver 127.0.0.1`；
- 浏览器：net-worker 拦截 UDP:53，用 Cloudflare DoH JSON 解析，按 DNS wire
  返回 A/AAAA；不伪造未解析的名字。
- Node：net backend 实现同一个虚拟 UDP:53 responder，用 `node:dns` 解析。
- 解析失败返回真实 NXDOMAIN/SERVFAIL；不把失败伪装成 0.0.0.0。

### 2.3 TLS / wget

- BusyBox 增加 `CONFIG_WGET`、`CONFIG_FEATURE_WGET_HTTPS`、`CONFIG_TLS`、
  需要的 `CONFIG_SSL_CLIENT`/crypto 符号；镜像增加 `/bin/wget` 链接。
- 内部 TLS 只提供加密/签名，不校验证书；README 和页面必须写明
  “HTTPS 可用但不做 CA 校验，不能当安全客户端”。
- 该 BusyBox 是 MMU 构建（`CONFIG_NOMMU` 关闭），HTTPS 由 `xfork()` 出的
  子进程在内核内跑 TLS，所以只能用 **`sh-async.wasm`（镜像的
  `/bin/busybox`）**；单进程 `busybox.wasm` 的 fork stub 会 ENOSYS。
  `CONFIG_SSL_CLIENT` 是 NOMMU 路径，本构建不编译。
- TLS 的随机数来自 `/dev/urandom`（不是 `getrandom` 系统调用）；宿主 VFS
  必须提供真实随机字节的设备语义，不能用静态文件冒充。
- `CONFIG_SHOW_USAGE` 只影响 `--help` 是否有 usage 文本；BusyBox 1.38 的
  `wget` 帮助不会列出 `http://`/`https://`，协议能力用运行时行为验收。
- 先验收 `http://`（relay/原生 TCP），再验收 `https://example.com`；
  若内部 TLS 对目标站点握手失败，如实报告，不伪造 HTML。

### 2.4 Relay 配置

- 浏览器页面不硬编码 token；支持 `?relay=wss://...`（测试）和页面设置
  `localStorage`；默认关闭网络，明确提示“需要独立部署的 relay”。
- 本地验收启动 `tools/ws-relay/relay-server.mjs`，用
  `ws://127.0.0.1:PORT`；线上验收用已部署的 `wss://` relay。
- relay 只转发 TLS 密文，不做 TLS 终止；域名/端口/字节数对 relay 可见。

## 3. 里程碑与验收

### N1（Node 原生网络）

- AF_INET TCP client/server、connect/accept、send/recv、EOF/错误码；
  DNS 虚拟 UDP:53；ppoll 就绪。
- 验收：guest 自写 socket fixture 对本地 TCP echo；BusyBox `wget -O-`
  访问本地 HTTP server；`wget -O- https://example.com` 真实 HTML（Node 出网）。

### N2（BusyBox wget/TLS）

- `busybox --list` 含 `wget`；镜像 `/bin/wget` 存在；
- HTTP 200、HTTPS 200 的真实响应体；TLS 不校验证书的安全说明。

### N3（浏览器 relay）

- Alpine 页启动嵌套 net-worker，relay 可配置；
- headless + 本地 relay + 本地 HTTP server：guest `wget` 返回真实 body；
- DoH 解析真实域名；relay 断开/无配置时明确报错，不静默挂起。

### N4（GitHub Pages 线上）

- 部署后 `check-pages-alpine-live` 增加真实 `wget -O- http(s)://...` 断言；
- 线上 relay 使用 `wss://`；验收输出真实 HTTP 状态/HTML 片段；
- 文档写清 relay 依赖、TLS 不校验证书、官方 x86_64 包仍不可用。

## 4. 非目标（本轮不做）

- 浏览器原生 UDP 任意目标（只做 DoH 的 UDP:53；UDP loopback 保留）。
- 官方 Alpine x86_64 包/apk 官方仓库（架构不匹配，不是网络问题）。
- TLS 证书链校验/客户端证书（BusyBox 内部 TLS 的限制）。
- `sendmsg/recvmsg` 全量 ancillary data、IPv6、socket 全部 options。
- 把 relay 打进 GitHub Pages（静态托管不能跑 TCP 中继）。

## 5. 风险

1. **Relay 可用性/滥用**：公开 relay 是出口边界；限流、Origin 白名单、
   不内置 token；没有 relay 时网络必须显式失败。
2. **TLS 语义**：BusyBox 内部 TLS 不校验证书；不能被宣传成安全 HTTPS。
3. **同步 syscall 与异步网络**：浏览器 Worker 阻塞在 SAB，网络必须在嵌套
   Worker 里异步完成；所有等待都要有超时/断开处理，不能永久卡死。
4. **DNS 差异**：DoH 只解析 A/AAAA；CNAME/搜索域/其他记录类型要明确边界。
5. **CORS/混合内容**：HTTPS 页面只能连 `wss://` relay；DoH 端点必须 CORS 友好。
6. **包管理器期望**：网络打通不等于能装官方 Alpine 包；页面必须继续写明。
