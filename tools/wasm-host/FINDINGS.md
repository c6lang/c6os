# P4a：node 宿主 shim（Linux ABI syscall + 网络桥）

## 1. 交付物与入口

| 文件 | 作用 |
|---|---|
| `imports.mjs` | `makeImports({ c6os, memory/getMemory, onWrite, onSyscall, trace })` → `{ env }`，唯一 funnel 是 `env.uya_wasm_syscall(nr,a1..a6)->i64`；同时提供 `env.memcpy/memmove/memset`。若有 `c6os.lx_syscall_wasm`（或 `c6os.exports.lx_syscall_wasm`）则**优先转发**，否则走 JS 默认实现。非枚举属性 `imports.setMemory(m)` / `close()` / `syscall` 供宿主使用。 |
| `net-worker.mjs` | SAB RPC 网络线程：socket/connect/send/recv/sendto/recvfrom/poll/getsockopt/close/DNS/SETTLS。以 `eval:true, type:'commonjs'` 启动（ESM worker 需要主线程一个事件循环 turn，而 wasm 的第一个 syscall 是同步的）。协议常量与 `CMD/ERR/TARGET` 从此文件导出。 |
| `dns.mjs` | 读 `/etc/resolv.conf`，`dgram` 发 **UDP 53 原始查询**（A/AAAA，EDNS0 OPT，跟随 CNAME），绝不调用 `getaddrinfo`/`dns.lookup`。 |
| `guest/net_roundtrip.c` | 最小 wasm32 测试 guest：裸 clang，无 libc，用 syscall 做 DNS + connect + poll + send + recv 的 HTTP 往返。`env.uya_wasm_cfg(key,ptr,cap)` 只从宿主取 host/port/path/session/token/model/tls/IP。 |
| `runner.mjs` / `run.mjs` / `run.sh` | 实例化 guest、收集 fd 1/2 写入、本地 mock 网关（在独立线程，主线程 poll 时 libuv 仍可响应）→ `PASS: wasm host net`。 |
| `check-opencode.mjs` / `check-opencode.sh` | 运行时 `source ~/opencode-suppurt.conf`，向 `${UYA_AGENT_BASE_URL%/}/chat/completions` 发带 `x-opencode-session` 的 `hi`，打印状态与脱敏片段。API key 只经进程环境变量进 guest 内存，**从不打印、不入仓**。 |

执行引擎是 node，没有 wasm 解释器；不修改 uya-agent 生成的 wasm，也不碰 `port/wasm/`、`abi/wasm-linux/`、`tools/wasm-run/`。

## 2. syscall 实现状态（Linux x86_64 号）

| 号 | 名称 | 状态与语义 |
|---:|---|---|
| 186 | gettid | 实现，固定返回 1（实测入口第一个 syscall）。 |
| 1 | write | 实现：fd 1/2 → stdout/stderr（或宿主 `onWrite`）；普通文件写；socket 经 SAB 写队列。 |
| 0 | read | 实现：fd 0 无数据 → `-EAGAIN`；普通文件按显式 `pos` 读；socket `recv` 语义（空队列 → `-11`）。 |
| 257 | openat | 实现：`AT_FDCWD=-100` 及普通路径，flags 透传给 `fs.openSync`，返回 node fd 映射后的 guest fd。 |
| 3 | close | 实现（文件 + socket + dgram）。 |
| 228 / 96 / 35 | clock_gettime / gettimeofday / nanosleep | 实现，严格指针 ABI；`nanosleep(req*, rem*)` 两参均为指针，按 ms 用 `Atomics.wait` 计时并清零 rem；`gettimeofday` 的 tz 可为 null。 |
| 41 | socket | 实现：AF_INET/AF_INET6 + SOCK_STREAM/SOCK_DGRAM；fd 表维护 readable/writable/nonblocking（当前默认非阻塞，符合 EAGAIN 要求）。 |
| 42 | connect | 实现：非阻塞语义（立即 0），TCP 直连优先、失败回退 HTTP CONNECT；UDP 设置 peer。sockaddr_in/in6 按 Linux 布局解析（端口网络序）。 |
| 44 / 45 | send / recv | 实现：连接中先排队，连接后写；无数据 `recv` → `-EAGAIN`；EOF → 0。 |
| 46 / 47 | sendto / recvfrom | 实现：UDP dgram，回填源 sockaddr 与 addrlen；TCP 退化为 send/recv。 |
| 7 | poll | 实现：**按请求的 events 过滤 revents**，未就绪时按 timeout 等待（无限超时封顶 30s）；文件/未知 fd 报 0（POLLNVAL 未填），**不对非 socket fd 无条件报就绪**；每次最多 8 个 fd，超出分批。 |
| 55 | getsockopt | 实现 SOL_SOCKET/SO_ERROR（写回 i32 与 optlen）；其他 opt → `-ENOPROTOOPT`。 |
| 5 / 8 / 79 | fstat / lseek / getcwd | 只读元数据最小实现：x86-64 144 字节 stat 布局、regular/char/socket 模式、文件 offset、cwd；socket `lseek` → `-ESPIPE`。 |
| 0x5554 / 0x5555 | SETTLS / DNS（扩展） | `SETTLS(fd, sni*, len)` 打开 node TLS（SNI=原主机名，证书按 node 默认校验）；`DNS(name*,len,out*,cap,family)` 走原始 UDP 53。 |

错误约定统一 `-errno`（如 EAGAIN=-11、EBADF=-9、ESPIPE=-29、ENOSYS=-38）。内存访问越界统一 `-EFAULT`。

**仍是 stub / 未实现**：`newfstatat(262)`、`readlink(89)`、`epoll_*`、`futex`、`ioctl/isatty/tcgetattr`（TUI/PTY）、`fork/execve/waitpid/setsid`（进程/DL 执行）、`sigaction/sigset`、`getrandom`。这些不在 P4a 的 hi 路径上；按 `FINDINGS.md §4` 的 P2 清单留给后续任务。

## 3. 实测结果

```
$ bash tools/wasm-host/run.sh
shim-selftest: read=-11 (EAGAIN) poll-nonsocket=0 clock=... nanosleep-rem=0 OK
HTTP/1.1 200 OK
x-echo-session: p4a-session-42
{"ok":true,"echo":"MOCK-GATEWAY-ECHO: hi","session":"p4a-session-42","path":"/hi","body_len":85}
PASS: wasm host net
```

```
$ node tools/wasm-host/dns.mjs opencode.ai
resolv.conf servers=192.168.68.1,fe80::ded8:7cff:fe5a:7a43 search=lan
opencode.ai -> 104.18.11.66 (A via UDP 53 192.168.68.1, query=opencode.ai)
```

- 本机 resolver 对**不带 EDNS0 OPT 记录**的 UDP 53 查询静默丢包（dig 也带 OPT）；`dns.mjs` 已固定追加 OPT（1232 字节 UDP size）。
- `localhost/127.0.0.1/::1` 与 `no_proxy` 条目（含 `127.0.0.0/8`、后缀域）直连，mock 网关实测走直连。
- 外部 HTTPS：默认先直连（本次实测 `direct egress ok for 104.18.x.x:443`）；`UYA_WASM_FORCE_PROXY=1` 强制走 `http://127.0.0.1:2334` 的 HTTP CONNECT，两条路径都拿到 200。
- `x-opencode-session` 原样透传（mock 网关回显 `x-echo-session` 且 body 中 session 一致）；自定义头未被剥掉。
- 真实请求（key/session 脱敏）：
  `HTTP status: 200OK`，片段 `{"object":"chat.completion","model":"hy4-flash-free","choices":[{"message":{"content":"Hello! How can I help you today?"...` —— 非空、非 mock。
- 代理隧道必须用 `tls.connect({ socket: raw, servername })` 包装；`new tls.TLSSocket(raw)` 在本机 hiddify 隧道上握手超时（已修正）。

## 4. 待接 c6os.wasm 的接口点

1. `makeImports({ c6os })` 已按统一约定检查 `c6os.lx_syscall_wasm`（也兼容 `c6os.exports`）。P2 的 `abi/wasm-linux` 导出同名符号后，**只需要在宿主把一个能访问共享 linear memory 的 c6os 实例传进来**；本文件的默认实现自动让位。
2. c6os 侧需按同一指针 ABI 读 guest 内存：`timespec{ i64,i64 }`、`timeval{ i64,i64 }`、`pollfd{ i32 fd, i16 events, i16 revents }`、144B `stat`、`sockaddr_in/in6`；返回值统一 i64 `-errno`。
3. 共享内存：本 shim 的 `setMemory/getMemory` 可对接同一块 `WebAssembly.Memory`；若 c6os 自行持有内存，则转发后无需再设置。
4. 若最终 guest 自带 Uya 纯 C TLS，保留 `socket/connect/send/recv/poll/getsockopt` 即可，`SETTLS` 扩展仅用于本任务的最小 guest。
5. 进程/PTY 类 syscall 仍退化；uya-agent 的 shell/MCP 工具需要 P2/P3 的 spawn 导入才能工作，不影响纯聊天路径。

## 5. P5：真实 uya-agent.wasm 在 c6os 后端跑通 `hi`

### 新增文件

- `tools/wasm-host/run-agent.mjs`：加载 `build/wasm-load/c6os.wasm` 与
  `build/wasm-probe/uya-full/agent.wasm`，用 `c6os_module_load/start/step/exit`
  真实加载并执行 agent；缺失 agent wasm 时只读调用
  `bash tools/wasm-probe/uya-full/run.sh` 生成。
- `tools/wasm-host/run-agent.sh`：运行时 `source "$HOME/opencode-suppurt.conf"`
  （不写入仓库、日志或回复），随后 `exec node run-agent.mjs`。
- `Makefile` 新增 `check-wasm-uya-live`（依赖 `c6os.wasm`）。

### 关键实现点

- agent 的 `env.uya_wasm_syscall` 经 `makeImports` 的宿主桥转到
  `c6.exports.lx_syscall_wasm`；所有跨 linear memory 的 I/O 缓冲区、
  `timespec/timeval/pollfd/stat/sockaddr/路径` 在 c6 scratch 区复制。
- P3 syscall 表未覆盖的 Linux 号在宿主桥补齐：`mmap(9)/mprotect(10)/munmap(11)`
  用 bump allocator + `memory.grow(512)`；`getcwd(79)`、`open(2)/access(21)`、
  `dup(32)`、`sigaltstack(83)`、`setsockopt(54)` 直接桥接。
- agent 的 DNS 查询不带 EDNS0 OPT，本机 resolver 静默丢包；用独立 Worker 运行
  本地 UDP-53 中继，把请求交给 P4a `dns.mjs`（带 OPT 的原始 UDP 53）后按
  **非压缩 DNS answer name** 回包（agent 自带解析器对压缩指针处理有差异）。
  中继必须在 Worker 中：主线程在 `Atomics.wait` 中无法处理 dgram 回调。
- `net-worker.mjs` 的 `CMD.RECV` 在队列空时短暂等待（而不是立刻 `-EAGAIN`），
  让 libuv 有机会刷新 UDP 发包；TCP `attach()` 清除前一次直连失败的 `s.err`，
  避免 HTTP CONNECT 代理隧道建好后仍返回旧的 `ECONNREFUSED`。
- `imports.mjs` 的 `SYS.RECV/RECVFROM` 以 `a[2]` 作为缓冲区长度（遵循 Linux
  ABI），避免把 TLS 分片按 agent 请求的 5 字节读成整包造成越界写。
- `x-opencode-session` 由 agent 自己生成，宿主未剥离；`UYA_AGENT_BASE_URL`
  使用 `https://opencode.ai/zen/go/v1/` + `chat/completions`。
- 回复提取优先取 handshake 之后的小块写入并拼接，日志/回复全程脱敏；
  出口不可达时打印 `SKIP: no egress` 并以 0 退出。

### 实测

```
$ make check-wasm-core && make check-wasm-load && bash tools/wasm-host/run.sh \
  && make check-wasm-uya-live
...
PASS: wasm host net
...
module_step id=1 rc=0
syscalls=GETTID:186,mmap:9,nr79:79,nr2:2,munmap:11,nr83:83[bridge],WRITE:1,nr21:21,GETTIMEOFDAY:96,nr32:32[bridge],CLOSE:3,SOCKET:41,CONNECT:42,SETSOCKOPT:54[bridge],SEND:44,RECV:45,nr72:72,READ:0
reply snippet: Hi! Howcan I help you today?
PASS: wasm uya-agent hi (reply: Hi! Howcan I help you today?)
```

回复为真实 LLM 输出（非 mock，非网关 echo）；秘钥、session、token 均未写入
仓库、日志或回复。完整验收链退出码 0。

### 仍需后续处理

- agent 的 `open/read` 类文件桥仍有部分路径为 `ENOENT`（resolv.conf、TOFU 等），
  聊天路径已通过 DNS 覆盖与默认配置绕过；完整文件语义需要 P3 扩展导入。
- `sigaction`、PTY/TUI、子进程/工具调用仍为 stub，不影响纯 `hi` 路径。
- 回复片段按 agent 分片输出拼接，词间空格偶有缺失（如 `Hi! Howcan ...`）；
  不影响真实回复判定。
