# wasm-alpine 浏览器 BusyBox TTY

纯 wasm 的 Alpine/BusyBox + apk 交互终端：页面里的 xterm.js 通过 SharedArrayBuffer
把键盘字节送进 DedicatedWorker，Worker 用**真实的**
`tools/wasm-linux/linux-host.mjs` + `vfs.mjs` 运行
`build/wasm-linux/sh-async.wasm`（BusyBox v1.38.0，含 ash、fork/exec），并可从
镜像里的 `/usr/bin/apk` 执行 `build/wasm-apk/apk.wasm`（apk-tools 2.14.13-r0，
wasm32）管理本地 `/repo/wasm` 仓库。没有模拟器、没有远程后端、没有静态假文本。

```
alpine.html / alpine-page.js
  xterm.js ──onData──▶ 页面行缓冲/本地回显 ──Enter──▶ SAB 输入环 ──▶ guest ash
  xterm.write ◀─ drain ── SAB 输出环 ◀── fs-shim writeSync(fd 1/2) ◀── guest
                                   Worker: alpine-worker.bundle.js
                                   = entry-worker + fs/process shims + memfs
                                     + tools/wasm-linux/{linux-host,vfs}.mjs
                                     + nested net-worker.bundle.js (DoH/TCP relay)
```

## 输入、本地回显与可用命令

Guest 的 std fd 不是内核 PTY：`TCSETS` 返回 `ENOTTY`，ash 不会回显输入；
浏览器 Worker 的 TTY 层只实现 VINTR 等少量行规程语义（见下文 Ctrl+C）。所以回显由页面自己完成：

- 可打印字符立即 `term.write(ch)` 显示并进入页面行缓冲；
- Backspace（`\x7f`/`\b`）删除最后一个 **grapheme**，再按它的显示宽度擦屏：
  CJK/全角/假名/Hangul/emoji 占 2 格，`中` 的擦除序列是 `\b\b  \b\b`；
  combining mark 和 ZWJ 序列作为一个整体，不会只删掉半个宽字符或半个
  emoji；
- Enter 显示 `\r\n`，把整行 + `\n` **一次**送入 SAB 输入环，清空行缓冲并记录
  历史；Up/Down 可取历史（简单实现，不处理行内光标）；
- Ctrl+C 显示 `^C\r\n`、清空缓冲并向 guest 发送 `\x03`。Guest 侧的 TTY 行规程
  把这个 VINTR 字节消费掉，不会把它当数据交给 `cat`；host 为前台 guest 投递
  真实 SIGINT（默认动作终止，已安装 handler 的程序走 handler）。ash 提示符处
  的 Ctrl+C 重新打印提示符，不会杀掉 shell；
- 空缓冲的 Ctrl+D 向 guest 发送 `\x04`，但**不**关闭 SAB（关闭输入仍是
  `__ALPINE.close()` 的显式 EOF 语义）；
- 方向键/ANSI 控制序列由页面消费，不当作普通字符回显。

宽字符由 `codePointWidth()` / `displayWidth()` 建模：CJK、全角、假名、
Hangul、emoji 等宽 2；combining mark、ZWJ 等附加码点宽 0；`Intl.Segmenter`
优先按 grapheme 切分，缺失时 fallback 到 `Array.from`。Up/Down 的
`redrawLine()` 先按旧行总显示宽度擦除再重画，不会逐 code point 擦 1 格。
本地缓冲 `lineText` 始终保存完整字符串，Enter 时整行作为 UTF-8 送 guest；
`pendingLine()` 可直接观察这个缓冲。

本地回显和本地帮助只是页面 UI，不是伪造的 guest 输出：
`__ALPINE.termText()` / `guestText()` 仍只包含真实从 SAB 输出环收到的 guest
字节；`__ALPINE.screenText()` 才包含本地回显后的完整屏幕。

`help` / `?` 是整行匹配的**页面本地**命令：显示以 `[help]` 开头的说明（48 个
BusyBox applet、`busybox --list`、独立的 `/usr/bin/apk`、本地仓库
`/repo/wasm`、官方 x86_64 包不可用的原因、`wget`/`curl` 的 HTTP/HTTPS
能力与 relay 依赖、`ifconfig` 的 guest 虚拟 `lo`、`ping` 的 relay ICMP
边界、页面侧 Tab 补全、真实 `LS_COLORS` 彩色 `ls`、缺失的 `git`，以及
`agent.html` 的 uya-agent TUI 链接），然后只向 guest 发送一个空行，让真实 ash
重新打印提示符。`clear`
也是本地 `term.clear()`，随后发空行恢复提示符。`help`/`clear` 不会被送进
guest，因此不会出现 `sh: help: not found` 之类的假输出。

Tab 补全完全由页面侧完成：页面启动时 fetch 一次同目录 `image.json`（失败时
退回静态镜像路径表），把 `kind: dir|file` 记录成路径/目录集合；Tab 只在本地
行缓冲里插入命令名或路径（命令位置补 BusyBox applet + `apk`/`curl`，参数
位置补 absolute/relative 路径），多个候选取最长公共前缀，唯一目录追加 `/`，
并把 Tab 字节丢弃，绝不写进 guest 输入环。guest cwd 从真实 ash 提示符
（`/home/user #`、`/home #`、`/ #` 等）学习，页面本地回显不参与判断。
`__ALPINE.status().completion` 暴露 `source`/`paths`，Tab 失效时 checker 能
直接看到回退源。

`top`/`vi`/`less`/`more` 这类全屏程序在提交后进入**原样按键模式**：页面不再
缓冲整行，单个 `q`、`ESC` 序列、`Ctrl+C`、`Enter` 等字节直接写入 SAB 输入环。
页面同时把 guest 输出尾部拼起来，检测到 ash 的 cwd 提示符（`/home/user #`、
`/home #`、`/ #` 等）后自动退出该模式，恢复正常行编辑。`top -b`/`--batch`
是批处理输出，不进入原样模式。该路径还依赖 `fs-shim.mjs` 的
`fdAvailableBytesSync(0)` 和 `linux-host.mjs` 的 `poll(2)` 就绪判断：SAB 有
未读字节时 poll 必须报告 `POLLIN`，否则全屏程序本身不会读取已经到达的键。

提示符也是 guest 输出，不是页面伪造的静态字符串：`entry-worker.mjs` 传给
`runWasm('/bin/sh')` 的环境是 `PS1='${PWD} # '`，BusyBox 以
`CONFIG_ASH_EXPAND_PRMT` 构建，ash 每次打印提示符都会重新展开当前 guest
cwd。初始 cwd 是 `/home/user`，所以首屏是 `/home/user #`；`cd /home`、
`cd /tmp`、`cd /` 后分别是 `/home #`、`/tmp #`、`/ #`。页面只把“以 `/` 或
`~` 开头、以 ` #` 结尾”的行当作提示符（`PROMPT_LINE_RE`），不再匹配旧的
硬编码 `/ #`。

信号路径不是按程序名特判：`tty-state.mjs` 在输入环里发现 VINTR（`0x03`）后
消费该字节并抛出带 `errno=EINTR`/`signal=SIGINT` 的错误；`vfs.mjs` 的
`asVfsError` 保留 `signal`；`linux-host.mjs` 的 `syscall` 捕获后交给已有的
`sysSignalSend(SIGINT, foreground_pid)`。因此 `cat` 走 SIG_DFL，被真实终止，
ash 的 `wait4` 得到 WIFSIGNALED（`$? = 130`）；`top`/ash 已安装的 handler 照常
同步执行；被 block 的信号保持 pending。ash 的 handler 以 `longjmp` 结束，而
当前 wasm32 musl 构建的 `longjmp` 是 `unreachable` trap，无法跨越宿主 JS 帧
恢复；host 只在这个特定 trap 且 handler 已经执行后，把下一次 fd 0 read 变成
一个合成换行，让 ash 的命令循环重新打印提示符，其他 handler trap 仍按错误
处理。输入字节只消费一次，不会重复投递信号。

不读 stdin 的前台程序同样会收到 SIGINT：`ping` 只轮询自己的 ICMP socket，从不
read fd 0。浏览器 shim 在每次 syscall 边界调用 `takePendingInterruptSync()`，
若输入环里已有 VINTR，就消费到该字节（同一行里它前面的字节按行规程丢弃）并
交给同一个 `sysSignalSend`；没有 `0x03` 时不消费任何普通文本。`ttyRead()` 的
回退仍在，但 syscall 边界已经先消费了字节，所以一次 Ctrl+C 只会投递一次
SIGINT，`ping 127.0.0.1`（无 `-c`）也会停在提示符前而不是继续灌
`recvfrom` 错误。

镜像有下列 **48** 个 BusyBox applet（均为 `/bin/<name> -> busybox`）：

```
ash awk cat clear cut date df dmesg du echo env false find free grep gzip head
ifconfig kill less ls mkdir mount nc nslookup ping printf ps pwd rm sed sh sleep
sort stat tail tar top touch tr true uname uptime vi wc wget which xargs
```

`apk` 不在这 48 个 applet 里：它是镜像中独立的静态 wasm 二进制
`/usr/bin/apk`（apk-tools 2.14.13-r0），配套 `/etc/apk/{arch,world,repositories}`、
已初始化的 `/lib/apk/db/*` 和本地仓库 `/repo/wasm/wasm32/{APKINDEX.tar.gz,
hello-1.0-r0.apk}`。guest 中可以真实执行：

```sh
apk --version
apk add --root / --allow-untrusted --repository /repo/wasm hello
hello
apk info
apk del hello
```

`curl` 也不是 BusyBox applet：镜像生成 `/usr/bin/curl`（POSIX sh）把
`-s/-S/-L/-k/-o/-O/--version/--help/URL` 映射到真实 `/bin/wget`，默认
`-O -` 输出 body，末尾 `exec /bin/wget` 保留真实退出码。它是 wget 兼容
子集，不是 libcurl；`-X/-d/-H/-I/-u/--json` 明确以 status 2 拒绝，
HTTPS 仍然不校验证书。`ifconfig lo` 显示 guest 虚拟回环 `127.0.0.1/8`
（UP/LOOPBACK），不伪造 `eth*`；`ping` 在配置 relay 的 `/icmp` 时发真实
ICMP，否则打印明确的不可用错误，绝不伪造 RTT。

包 payload 是 wasm32（`/usr/bin/hello` 输出 `hello from wasm apk`），不是 x86
ELF。**官方 Alpine x86_64 仓库不可用**：架构不匹配、没有签名链（本地仓库用
`--allow-untrusted`），x86 ELF 无法在 wasm guest 执行；`apk` 本身也只会读
本地 `/repo/wasm`，不会因为 guest 有网络就变成在线包管理器。`git` 仍不在
镜像里；`wget` 已内置（HTTP 与 HTTPS，见下文“网络”），页面不会、也不能把
缺失命令伪装成可用。`ps`/`top`/`free` 是真实的
BusyBox applet，读取由 `linux-host.mjs` procfs 按当前 guest 进程表/内存模型
生成的 `/proc`，不是页面静态文本。要确认 guest 自己的清单，运行
`busybox --list` 或 `ls /bin; ls /usr/bin`。

## 网络（浏览器 guest 客户端）

Guest 的 AF_INET 客户端能力来自 `linux-host.mjs` 的 `options.net` 注入点，页面
里由嵌套的 `net-worker.js` 实现：

- TCP client：经 WebSocket relay（`tools/ws-relay/relay-server.mjs`）转发原始
  字节；relay 只看到目标 host/port/字节数，不做 TLS 终止；
- DNS：guest `/etc/resolv.conf` 是 `nameserver 127.0.0.1`，net-worker 拦截
  UDP:53 并用 DoH JSON 解析（默认 Cloudflare，`?doh=` 可覆盖或置空禁用）；
  已真实验收的**主机名**链路是 `getaddrinfo()` → musl resolver → guest 虚拟
  UDP:53 → DoH → relay TCP → guest 内 TLS（SNI 为查询的域名）；
- 只有客户端：没有 `listen/accept`，guest 不能当服务端；
- relay 配置的优先级是：显式 `?relay=ws(s)://...`（显式空值会关闭本次外部
  网络）> localStorage 保存值 > 构建期 `config.js` 的
  `window.__B3_DEFAULTS__.relayUrl`。`config.js` 由 Pages 构建脚本用
  `PAGES_RELAY_URL` 生成（线上是公开的 `https://relay.ersunfu.cn/public`，
  不是 secret）；页面把 `https://` 归一化成 `wss://`，net-worker 再追加
  `/connect?host=...&port=...`。本地 `web/config.js` 是空 stub，所以本地
  验收仍然默认离线，由各 checker 起自己的 relay；
- 页面源码和 `config.js` 都不内置 token/key；未配置 relay 时网络显式失败。
- Node 宿主没有实现原生 `node:net`/`node:dgram`/`node:dns` backend；
  `options.net` 只是注入点，裸 Node 跑 guest 时 TCP/DNS 会干净地报错。

`wget` 由 BusyBox 自己完成 HTTP/TLS，**不是**宿主代下：

```sh
wget -O- http://example.com/           # 明文，经 relay
wget -O- https://example.com/          # 密文在 guest 内解开
curl -sS http://example.com/           # /usr/bin/curl -> 真实 /bin/wget
curl -sS https://example.com/          # wget 兼容子集，仍不校验证书
```

HTTPS 用 BusyBox 内部 TLS（`CONFIG_TLS`），**不校验证书链**，会打印
`note: TLS certificate validation not implemented`；它不是安全 HTTPS 客户端。
TLS 的随机数来自 `/dev/urandom`：VFS 的 `DEVICE_NODES` 把 `/dev/urandom`、
`/dev/random` 当字符设备，每次 `read()` 调宿主 `crypto.randomBytes`
（浏览器 build 走 Web Crypto），镜像里的空文件只是 readdir/stat 占位；
`/dev/null` 是真实 EOF/丢弃语义，写不会增长文件。HTTPS 的 fork/TLS 子进程
要求可 fork 的 `sh-async.wasm`，单进程 `busybox.wasm` 不可用。

验收（都只连本地 server，无公网）：

```sh
node tools/wasm-linux/check-devrandom.mjs                    # /dev/urandom + /dev/null
node tools/wasm-alpine-pages/browser/check-browser-net.mjs   # nc + DoH + Ping/Ctrl+C + 无 relay 失败
node tools/wasm-alpine-pages/browser/check-browser-wget.mjs  # wget/curl HTTP+HTTPS + DoH 主机名 + TLS note
```

`check-browser-wget.mjs` 起本地 relay、HTTP server、自签 HTTPS server
（证书测试时用 openssl 生成，不入库）和 DoH endpoint，断言 server 真的收到
请求、guest 打印真实 body、HTTPS 完成真实握手，并保留 TLS 不校验证书的
note。DoH 主机名（`wget.wasm.test`）是**必需**断言：DoH 端点必须被查询该
名字（至少一条 A 记录），HTTPS 请求必须带 `servername === wget.wasm.test`，
任何失败都直接失败。同一脚本还会执行 `curl -sS https://wget.wasm.test:<port>/...`
（即 `/usr/bin/curl` 的 wget 兼容子集）并断言同一个本地 HTTPS server 收到带
SNI 的加密 GET、guest 打印真实 body；末行
`PASS: wasm-alpine browser wget+curl http+https+dns`。

线上 Pages 验收用 `tools/wasm-browser/check-pages-alpine-live.mjs`（真实部署，
需要公网）。它会读取站点 `/config.js`，断言公开 `relayUrl` 存在、可解析且
没有 key/token 字段；在 shell 提示符就绪后断言 `status.netBridge.relay` 以
`wss://relay.ersunfu.cn/public` 开头（页面把 https 归一化为 wss，允许尾斜杠
差异）；在 guest 里执行真实外部
`wget -T 30 -q -O - https://example.com/` 和
`curl -sS https://example.com/`，断言 transcript 含
`Example Domain`，且该命令窗口内没有 `bad address` / `can't connect` /
`connection refused`；`ifconfig lo` 断言 127.0.0.1/UP/LOOPBACK/255.0.0.0
且没有伪造 `eth*`；`ping -c 1 127.0.0.1` 在 relay 支持 `/icmp` 时断言真实
RTT 和提示符返回，否则打印带原因的 `SKIP`（不伪造 RTT），等待上限约 90 s。该 checker 的
`PASS: live GitHub Pages Alpine TTY` 只代表当次真实部署验收通过，本文档不
预先声明线上 PASS。

## 复现

```sh
# 前置：build/wasm-linux/sh-async.wasm 与 build/wasm-apk/apk.wasm 已生成
bash tools/wasm-alpine-image/build-image.sh
node tools/wasm-alpine-image/check-image.mjs
node tools/wasm-alpine-pages/browser/build.mjs
node tools/wasm-alpine-pages/browser/install-web.mjs
node tools/wasm-alpine-pages/browser/check-browser-tty.mjs
node tools/wasm-alpine-pages/browser/check-browser-net.mjs
node tools/wasm-alpine-pages/browser/check-browser-wget.mjs
```

`build.mjs` 要求完整镜像（`bin/busybox`、`bin/sh`、`usr/bin/apk`、
`repo/wasm/wasm32/APKINDEX.tar.gz`、`hello-1.0-r0.apk`）；缺失时会尝试运行
`bash tools/wasm-alpine-image/build-image.sh`，失败则明确退出，不会再生成
一个没有 apk 的“最小镜像”。`install-web.mjs` 把生成产物复制到 `web/alpine/`，
包括 `net-worker.bundle.js`、`image/**` 和 `image.json`，并校验
bundle/net worker/manifest 的字节数与 sha256 以及页面/tty-layout 版本一致。

`check-browser-tty.mjs` 在真实 headless Chromium（`/usr/bin/chromium`，
CDP 驱动）里启动页面，等待真实 ash 横幅和首个 cwd 提示符 `/home/user #`，用
`window.__ALPINE.type()` 和 CDP 键事件断言：

1. 终端屏幕上出现页面本地回显的命令行 `echo ALPINE-WASM-OK`；
2. CJK 行编辑：`__ALPINE.type('中文测试')` 后 `pendingLine()` 精确为
   `中文测试`，当前屏幕行也含这四个字；发 4 次 `\x7f` 后 `pendingLine`
   依次变为 `中文测`/`中文`/`中`/空串，当前屏幕行不再含 `中/文/测/试`；
   再输入 `中文` + Enter，真实 guest 报 not-found 后 shell 提示符回来，
   `pendingLine()` 为空且没有 `RuntimeError`/trap；
3. 同时存在一条**独立**的 guest 输出行 `ALPINE-WASM-OK`（不是命令回显）；
4. `help\r` 出现页面本地 `[help]`、48 个 BusyBox applet、`busybox --list`、
   `/usr/bin/apk`、`/repo/wasm`、官方 x86_64 不可用说明、`wget`/`curl`
   能力与 relay 依赖、`ifconfig`/`ping`、Tab 补全、`LS_COLORS` 彩色 `ls`、
   `agent.html` 的 uya-agent 链接，以及缺失的 `git`，且 `[help]` 不出现在
   guest transcript；
4a. `ec` + Tab 后 `pendingLine()` 变为 `echo` 且写入 guest 的字节数为 0；
    `cd /ho` + Tab 后变为 `cd /home/`，Enter 后真实提示符为 `/home #`；
4b. `ifconfig lo` 由 guest 输出 `127.0.0.1`/`UP`/`LOOPBACK`/`255.0.0.0`，
    且没有 `eth*` 或 `RuntimeError`；
4c. `ls /` 的原始 guest 字节（`termText`，不是会丢 SGR 的 xterm 屏幕文本）
    含真实 `ESC [` SGR 序列，证明 `TERM`+`LS_COLORS`+isatty 彩色路径开启；
4d. `cd /nonexistent` 打印 ash 的 can't-cd 错误后，`echo alive` 仍由真实
    guest 执行，shell 没有 trap；
5. 随后 `ls /bin` 仍由 guest 执行并输出含 `busybox`；
6. `ls /` 由 guest 列出镜像根目录 `bin`/`dev`/`etc`/`home`/`proc`/`root`/`tmp`；
7. 首个提示符精确为 `/home/user #`，guest `pwd` 输出 `/home/user`；
   `cd /home` 后提示符 `/home #` 且 `pwd` 输出 `/home`，`ls /home` 输出
   `user`；`cd /tmp` 后提示符 `/tmp #`、`pwd` 输出 `/tmp`；`cd /` 后提示符
   `/ #`、`pwd` 输出 `/`（没有 `can't cd`/trap）；
8. `ps` 输出真实 pid 1 行（`1 root ... R/S`，不是静态文本），
   `top -b -n 1` 输出 `Mem:`/`CPU:`/`PID PPID` 标题行，`free` 输出
   `Mem:`/`Swap:` 行；三者都读实时 `/proc`，没有 `RuntimeError`/trap；
9. 交互 `top` 也真实验证：发送 `top\r` 后等全屏刷新，再发**单个 `q`（不带
   Enter）**，断言 ash 提示符回来且页面退出原样模式；随后真实执行
   `ls /` 并断言根目录内容仍出现。再用 `Ctrl+C` 重复一次，作为兜底；
10. `Ctrl+C` 是真实 SIGINT，不是喂给 guest 的数据：`cat\r` 后输入 `hello\r`
    确有 guest 回显，单发 `\x03` 后 cat 被终止、ash 提示符回来、`echo $?` 为
    `130`、`ps` 中没有 cat 行，随后真实 `ls /` 仍列出根目录；空提示符上再按
    Ctrl+C 不杀 shell，`echo SHELL-ALIVE\r` 仍有 guest 输出；
11. `apk --version` 输出 `apk-tools 2.14.13-r0, compiled for wasm32.`；
    `apk add --root / --allow-untrusted --repository /repo/wasm hello` 输出
    `(1/1) Installing hello (1.0-r0)` 和 `OK: ... in 1 packages`；
    `hello` 输出 `hello from wasm apk`；`apk info` 列出 `hello`；
    `apk del hello` 输出 `(1/1) Purging hello (1.0-r0)` 和
    `OK: ... in 0 packages`；
12. page、tty-layout import 与 Worker URL 带同一个 `ASSET_VERSION`，旧缓存
    Worker 不能和新页面静默配对；
13. 最后关闭输入环，断言 guest EOF 退出 `rc=0`。

末尾打印完整终端屏幕尾部（含命令行回显、`[help]`、ps/top/free 与 apk 生命周期）
与 guest-only transcript，末行是：

```
PASS: wasm-alpine 48-applet apk userland
```

失败时会打印页面 console、Worker 错误、完整 status JSON 和终端尾部并 `exit 1`。
可覆盖的环境变量：`CHROMIUM=/path/to/chromium`、`ALPINE_TTY_TIMEOUT_MS`、
`ALPINE_TTY_PROMPT_TIMEOUT_MS`、`ALPINE_TTY_COMMAND_TIMEOUT_MS`、
`WASM_ALPINE_DEPS_DIR`、`WASM_ALPINE_IMAGE`。

## 产物与镜像

`build.mjs` 只写 `build/wasm-alpine-pages/browser/`（`build/` 不入库）：

| 路径 | 内容 |
| --- | --- |
| `alpine-worker.bundle.js` | esbuild 打出的 Worker bundle，含真实 `linux-host.mjs`+`vfs.mjs` |
| `net-worker.bundle.js` | 嵌套 classic Worker：guest UDP:53 DoH + TCP-over-WebSocket relay，由 TTY Worker 以 `?v=<ASSET_VERSION>` 启动 |
| `image/` | 完整镜像（`bin/busybox` + applet symlink + `usr/bin/apk` + `etc/apk/*` + `lib/apk/db/*` + `repo/wasm/wasm32/*` + `etc/*` + `dev/{null,random,urandom}` + `home/user` + `tmp` + 空 `proc/`） |
| `image.json` | 镜像清单：目录/普通文件/symlink、大小、sha256、guest 路径，以及 `apk`/`repo` 元数据 |
| `build-info.json` | bundle/镜像/busybox/apk/repo 的字节数与 sha256（checker 交叉校验） |
| `site/` | 本地验收站点：`alpine.html`、`alpine-page.js`、`tty-layout.mjs`、`alpine-worker.bundle.js`、`net-worker.bundle.js`、`image.json`+`image/`、`vendor/xterm/`、`coi-serviceworker.js` |

镜像来源优先级（每个候选都必须是**完整镜像**）：

1. `WASM_ALPINE_IMAGE` 指定的目录；
2. 已存在的 `build/wasm-alpine-image/image`；
3. 旧的 `tools/wasm-alpine-image/image`；
4. 都不满足则运行 `bash tools/wasm-alpine-image/build-image.sh` 后重新检查。

完整镜像的判据是同时存在 `bin/busybox`、`bin/sh`、`usr/bin/apk`、
`repo/wasm/wasm32/APKINDEX.tar.gz` 与 `repo/wasm/wasm32/hello-1.0-r0.apk`。
不再有“只复制 busybox、没有 apk”的降级路径。

镜像里几个不显眼但必要的项：

- `/proc` 在镜像里只是空目录；内容由 `linux-host.mjs` 的 `createProcfs()` 按
  当前 guest 进程表/内存模型动态生成。`/proc/self/exe` 因此不再需要镜像里的
  symlink：BusyBox ash 的 `FEATURE_SH_STANDALONE` 在 fork 后
  `execve("/proc/self/exe", argv)`，VFS 直接从 live 进程的 `execPath` 解析；
- `dev/null`、`dev/urandom`、`dev/random` 在镜像里是零长普通文件，只是
  readdir/stat 的占位；`vfs.mjs` 的 `DEVICE_NODES` 按 guest 路径把它们变成
  真正的字符设备：`/dev/null` 读 EOF、写丢弃、`lseek` 恒 0；`/dev/urandom`
  和 `/dev/random` 每次 `read()` 都返回宿主新随机字节（不是静态内容，也不是
  一次缓存后重复）；
- `/etc/apk/arch` 必须是 `wasm32`，`/etc/apk/repositories` 指向 `/repo/wasm`，
  `/lib/apk/db/` 必须可写；镜像预置一个空但合法的 DB
  （`installed`/`triggers`/`lock`/`scripts.tar`），因此 guest 里的
  `apk add` 不需要 `--initdb`；
- `/repo/wasm` 是本地静态文件仓库，`hello-1.0-r0.apk` 的 payload 是
  `/usr/bin/hello`（wasm32）和 `/usr/share/hello/README`，不是 x86 ELF。

## TTY 协议（`tty-layout.mjs`，页面与 Worker 共用）

一个 `SharedArrayBuffer`：64 B 控制字（16×Int32）+ 8 KiB 输入环 + 256 KiB
输出环；环大小是 2 的幂，用 head/tail 计数与 mask 访问。

- 输入：页面的行编辑器把**完整行**写环并 `Atomics.store/notify(IN_HEAD)`；
  Worker 的 `readSync(0)` 在 `Atomics.wait(IN_HEAD)` 上阻塞，只有页面
  `__ALPINE.close()` 置 `IN_CLOSED` 后才返回 EOF（空环绝不冒充 EOF）。
- 输出：Worker 写满输出环后 `Atomics.wait(OUT_TAIL)`，页面 drain 后发布
  `OUT_TAIL` 并 notify；页面消失时置 `PAGE_CLOSED`，Worker 以 EPIPE 结束而
  不是永久阻塞。
- 几何：页面把 cols/rows 写进控制字；`process.stdout.columns/rows` 与
  `TIOCGWINSZ` 都读同一份数据，`term.onResize`/窗口 resize 即时更新。
- 计数器（`guestOutBytes`/`guestInBytes`/`readCalls`/`waitCalls`/`outAckBytes`）
  只统计真实过环的字节；`localEchoBytes` 只统计页面本地写的字符，二者不混用。

`alpine.html` 用 `coi-serviceworker.js`（未隔离时自动注册并 reload）兜底；
本地 checker 的 HTTP server 直接发
`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy:
require-corp`，所以 `crossOriginIsolated === true`、SAB 可用。

## 页面/Worker 缓存版本

Pages 对同名资源默认缓存 10 分钟，而页面（`alpine-page.js`）和 Worker
（`alpine-worker.bundle.js`）是两个独立请求。新页面配到浏览器缓存的旧 Worker
会让旧行为继续存在（例如旧 Worker 的根目录/切换目录问题），即使 echo/help 等
页面本地 UI 已经更新。当前版本号是 **`17`**。因此 `alpine-page.js` 顶部的
`ASSET_VERSION` 同时用于：

- `index.html` 的 `alpine-page.js?v=<版本>`；
- 页面的 `./tty-layout.mjs?v=<版本>` import；
- Worker 的 `alpine-worker.bundle.js?v=<版本>`（`status.workerUrl`）；
- `coi-serviceworker.js` 对受控导航请求使用 `cache: 'no-cache'`，让新的
  `index.html` 尽快替换旧页面。

版本号不一致时 `check-pages-alpine.mjs` 会失败；任何页面/Worker 行为变更都要
bump `ASSET_VERSION`，仅文档变更不需要。

## 一个不在本目录修复的边界：`root: "/"` 与 Vfs 沙箱

`Vfs._insideRoot()` 用 `realPath === root || realPath.startsWith(root + "/")`；
当 root 为 `/` 时前缀是 `//`，任何真实路径都不匹配。浏览器 memfs 卷本身挂载在
`/`，整个卷就是 guest root，因此 `fs-shim.mjs` 在 guest root 为 `/` 时把
`realpathSync` 的**沙箱见证值**报告为 `/`（`__setGuestRoot` 在 `runWasm` 前
调用）。文件数据仍走 `Vfs.resolve()` 返回的真实 memfs 路径；非 `/` root 时
保持 memfs 原行为。这样 required 的
`runWasm('/bin/sh', { root: '/', cwd: '/home/user', ... })` 才能工作，且不需要
改 `vfs.mjs`。

## 边界（明确不是什么）

- 这是 **wasm-linux Alpine 基础用户态 + apk-tools + 本地 wasm 仓库**，不是
  官方完整 Alpine，也不是动态链接包集。镜像有上面 48 个 BusyBox applet、
  `/usr/bin/apk`、`/usr/bin/curl`（wget 兼容子集）、`/repo/wasm` 中本地的
  wasm 包，以及 `sh-async.wasm` 的
  静态链接 libc。
- `apk` 是真的 apk-tools，但只能读本地 `/repo/wasm`；没有签名链
  （`--allow-untrusted`），官方 Alpine x86_64 仓库因架构不匹配不可用，也不能
  用 `apk add` 安装 x86 ELF。guest 有客户端网络并不改变这一点：`apk.wasm`
  没有 HTTPS 下载/仓库签名链，本页面也不把 relay 变成在线包源。
- 不是 uya-agent 页面，也不是 c6os TUI；与本仓库 `web/` 的现有页面互不影响。
- 不是远程 TTY/模拟器：网络只是 guest 的**客户端** socket（relay + DoH），
  没有 `listen/accept`、没有 host spawn，`hostExec` 恒为
  `{ enabled: false }`；所有 shell 输出都来自 wasm guest 的 `write(2)`。
- 没有内核 PTY/job control/会话与进程组；终端的三个 std fd 由 `process.stdin/
  stdout/stderr.isTTY` + `TCGETS/TIOCGWINSZ` 模拟，足够 ash 交互，
  `tcsetattr` 在 std fd 上返回 `ENOTTY`。这正是页面必须自己做行编辑/回显的
  原因，也是 `help` 只能由页面本地提供的原因。
- **`exit` builtin 会触发 guest trap**：`sh-async.wasm` 的 ash 用 `longjmp`
  实现 `exit`，Asyncify 无法跨过该 `longjmp`（wasm `unreachable`）。页面会显示
  真实的 Worker 错误并停止；正确结束会话的方式是关闭输入（EOF，验证为
  `rc=0`）。这是该预构建镜像的既有问题，本目录不伪造成功。
- 本轮未发布 GitHub Pages（按任务要求）；部署时需让 Pages 具备 COOP/COEP
  （`coi-serviceworker.js` 已随 site 复制）并把 `site/` 作为静态根。

## 文件

| 文件 | 作用 |
| --- | --- |
| `build.mjs` | esbuild bundle、完整镜像校验/复用或构建、`image.json`（含 apk/repo 元数据）、site 组装、build-info |
| `install-web.mjs` | 把 `site/` 的 `index.html`/页面/bundle/`net-worker.bundle.js`/tty-layout/`image.json`/`image/**` 同步到 `web/alpine/`，校验版本与 bundle/net worker sha256 |
| `entry-worker.mjs` | 收 SAB → fetch 镜像进 memfs → `runWasm('/bin/sh')` → 状态/统计消息 |
| `fs-shim.mjs` | memfs + std fd 0/1/2 绑定 TTY 环 + poll 就绪 `fdAvailableBytesSync(0)` + root `/` 沙箱见证 |
| `tty-state.mjs` | Worker 侧阻塞读/流控写/输入就绪/计数 |
| `tty-layout.mjs` | 页面/Worker 共用的 SAB 布局与视图 |
| `process-shim.mjs` | `process` polyfill；stdio `isTTY`/`columns`/`rows` 来自 TTY |
| `alpine.html` / `alpine-page.js` | xterm 页面、页面侧行编辑/本地回显、页面侧 Tab 补全（`image.json` + 静态回退 + 真实提示符 cwd）、全屏程序原样按键、SAB 输入/输出/缩放桥、`window.__ALPINE`；`ASSET_VERSION` 给页面/Worker/tty-layout 的 URL 加同版本查询串；`help` 列出 48 applet + apk + curl + ifconfig/ping + 本地仓库 + Tab/彩色 ls/uya-agent 边界 |
| `check-browser-tty.mjs` | HTTP server + headless Chromium CDP 验收（本地回显 + 真实 guest 输出 + Tab 补全 + 48-applet help + `ls /` 根目录 + 原始字节 SGR 彩色 ls + `ifconfig lo` + `cd /home`/`pwd` + can't-cd 后 `echo alive` + `ps`/`top -b -n 1` + 交互 `top`+`q`/`Ctrl+C` + `cat` 被真实 SIGINT 终止/`$?=130`/ps 无残留 + 空提示符 Ctrl+C 不杀 shell + `free` 实时 `/proc` + apk add/hello/info/del + EOF） |
| `check-browser-net.mjs` | 本地 relay + DoH + TCP target：`nslookup` 走 DoH、`nc` 走 relay 打到真实 HTTP 请求行、`ping -c 1` 拿到 echo reply、无 `-c` 的 `ping 127.0.0.1` 被真实 `Ctrl+C` 终止且提示符/后续命令恢复（用 test-only 的本地 `/icmp` echo endpoint，不依赖主机 `ping` 或公网）、refused relay 可见失败且提示符返回 |
| `check-browser-wget.mjs` | 本地 relay + HTTP + 自签 HTTPS + DoH：`wget -O-` 取回真实 HTTP body、guest 内 TLS 握手并取回 HTTPS body、`curl -sS` 经同一个 `/bin/wget` 路径取回真实 HTTPS body、保留 TLS 不校验证书的 note、DoH 主机名的 getaddrinfo/DoH/SNI 全链路（必需）、refused relay 可见失败；末行 `PASS: wasm-alpine browser wget+curl http+https+dns` |
| `crypto/child_process/url/buffer/events/stream` shim | 浏览器没有的 Node 内置模块（`globals-install`/`inject-*` 同 spike） |

依赖 `esbuild`/`memfs`/`path-browserify`/`buffer` 只装在
`/tmp/alpine-spike-deps`（`WASM_ALPINE_DEPS_DIR` 可改），仓库没有新增
`package.json`、没有提交二进制。
