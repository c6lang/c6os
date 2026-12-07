# wasm Alpine BusyBox + apk TTY（Pages 根页面）

这里是 GitHub Pages 站点的根页面资产：一个**预构建的 wasm Alpine 基础镜像**
交互终端。页面里的 xterm.js 通过 `SharedArrayBuffer` 把键盘字节送进
DedicatedWorker；Worker 用 `tools/wasm-linux/linux-host.mjs` + `vfs.mjs` 运行
`build/wasm-linux/sh-async.wasm`（BusyBox v1.38.0，ash），并可按需执行
`build/wasm-apk/apk.wasm`（apk-tools 2.14.13-r0，wasm32）。所有 shell 输出都来自
wasm guest 的 `write(2)`，没有静态假文本。

## 输入会本地回显

Guest 的 std fd 不是内核 PTY：`TCSETS` 返回 `ENOTTY`，所以 ash 不会回显输入；
浏览器 Worker 的 TTY 层只实现 VINTR 等少量行规程语义（见下文 Ctrl+C）。页面
因此自己做行缓冲和本地回显：

- 可打印字符立即显示；Backspace 按 **grapheme** 删除最后一个显示字符，并按
  其显示宽度擦除（CJK/全角/假名/Hangul/emoji 占 2 格，所以 `中` 用
  `\b\b  \b\b`，不会留下半个宽字符；combining mark/ZWJ 序列作为一个整体）；
  Enter 显示换行并把整行一次送入 SAB；Ctrl+C 显示 `^C` 并发送 `\x03`——Worker 的 TTY 行规程消费
  VINTR 并向**前台 guest** 投递真实 SIGINT（`cat` 被终止、ash `wait4` 得到
  `$?=130`；已安装 handler 的程序走 handler；空提示符上按 Ctrl+C 只重出提示符，
  不杀 shell）；空行 Ctrl+D 发送 `\x04`，不关闭输入；方向键会取历史或忽略，
  不会回显乱码。
- `top`/`vi`/`less`/`more` 是**全屏程序**：提交命令后页面进入原样按键模式，
  `q`、`ESC` 序列、`Ctrl+C`、`Enter` 等单键字节直接进入 SAB；检测到 guest 的
  ash 提示符（如 `/home/user #`、`/home #`、`/ #`）后自动恢复正常行编辑。
  `top -b`/`--batch` 仍是普通批处理。
  这条路径还要求 host 的 `poll(2)` 能看见 SAB 中已到达的输入（`fs-shim.mjs`
  的 `fdAvailableBytesSync(0)`），否则 BusyBox `top` 不会读取已到达的按键。
- 提示符由 guest 自己打印，不是页面拼的假文本：Worker 传入
  `PS1='${PWD} # '`，BusyBox 开启 `CONFIG_ASH_EXPAND_PRMT`，ash 每次重出
  提示符都会展开当前 guest cwd。因此初始是 `/home/user #`，`cd /home` 后是
  `/home #`，`cd /tmp` 后是 `/tmp #`，`cd /` 后是 `/ #`。
- 本地行编辑按显示宽度而不是 UTF-16 code unit 计算：`Intl.Segmenter` 把
  base + combining marks、ZWJ emoji 序列等合成一个 grapheme；`displayWidth()`
  对 CJK/全角/假名/Hangul/emoji 记 2 格，combining/ZWJ 附加部分记 0。Up/Down
  历史重画先用整行显示宽度清除再重画，避免宽字符残影。环境没有
  `Intl.Segmenter` 时 fallback 到 `Array.from`。`lineText` 仍是完整 UTF-8
  行，Enter 时整行送 guest。
- 本地回显只是页面 UI，不是 guest 输出：`window.__ALPINE.termText()` 仍只包含
  真实 guest 字节，`screenText()` 才包含完整屏幕。
- `help` / `?` 由页面本地处理，显示以 `[help]` 开头的说明（48 个 BusyBox
  applet、apk、curl、ifconfig/ping、Tab/彩色 ls、uya-agent 链接与网络边界）
  后，只向 guest 发一个空行让真实 ash 重出提示符；`clear` 也是本地清屏。
  它们不会进入 guest，因此不会出现 `sh: help: not found`。
- Tab 补全由页面完成：fetch 同目录 `image.json`（失败退回静态路径表），命令
  位置补 applet/`apk`/`curl`，参数位置补 absolute/relative 路径；cwd 从真实
  ash 提示符学习，Tab 字节不进入 guest 输入环。

## 命令边界

镜像有 **48** 个 BusyBox applet（`/bin/<name> -> busybox`）：

```
ash awk cat clear cut date df dmesg du echo env false find free grep gzip head
ifconfig kill less ls mkdir mount nc nslookup ping printf ps pwd rm sed sh sleep
sort stat tail tar top touch tr true uname uptime vi wc wget which xargs
```

`apk` **不是** BusyBox applet，而是镜像里独立的静态 wasm 二进制
`/usr/bin/apk`（真实 apk-tools 2.14.13-r0）。镜像同时带有：

- `/etc/apk/{arch,world,repositories}`：`arch=wasm32`、空的 world、
  repositories 指向 `/repo/wasm`；
- 已初始化的 `/lib/apk/db/{installed,triggers,lock,scripts.tar}`，因此
  `apk add` 可直接写入，不需要 `--initdb`；
- 本地 wasm 包仓库 `/repo/wasm/wasm32/`：
  `APKINDEX.tar.gz` + `hello-1.0-r0.apk`（payload 是 wasm32 二进制）。

在真实 guest 里可以执行：

```sh
apk --version
apk add --root / --allow-untrusted --repository /repo/wasm hello
hello
apk info
apk del hello
```

`hello` 的 payload 是 `/usr/bin/hello`（wasm，不是 ELF），输出
`hello from wasm apk`。**官方 Alpine x86_64 包不可用**：架构不匹配、没有签名链
（本地仓库用 `--allow-untrusted`），x86 ELF 不能在这个 wasm guest 里执行；
`apk` 也只读本地 `/repo/wasm`。`git` 不在镜像里；`wget` 已内置（HTTP 与
HTTPS，见下文“网络（仅客户端）”）。`/usr/bin/curl` 是 build-image.sh 生成的
POSIX sh 兼容层，把 `-s/-S/-L/-k/-o/-O/--version/--help/URL` 映射到真实
`/bin/wget`，默认 body 到 stdout、`exec` 保留退出码；它不是 libcurl，
`-X/-d/-H/-I/-u/--json` 以 status 2 拒绝，HTTPS 仍不校验证书。`ifconfig lo`
只显示 guest 虚拟回环 `127.0.0.1/8`，`ping` 在 relay 提供 `/icmp` 时发真实
ICMP、否则明确报不可用，不伪造 RTT。`busybox --list`（或
`ls /bin; ls /usr/bin`）是 guest 自己的清单；页面不会把缺失命令伪装成可用。
`jobs`/`fg`/`bg`/`set -m`/`kill %1` 也不可用：它们不是 applet，这个镜像的
ash 也没编 job control builtin，只有按 pid 的 `kill` 和 `cmd &` + `wait` 是真的
（见“后台任务与信号”）。

## 进程生命周期与内存

`linux-host.mjs` 里每个 guest 进程都有自己的 `WebAssembly.Instance` 和线性内存：
可 fork 的 BusyBox 一启动就预留 `ASYNCIFY_SCRATCH`（32 MiB）+ 堆 headroom
（64 MiB）+ 2 MiB 镜像 = **102,760,448 B**。这块运行时只在进程**被 `wait4`
回收**时释放，不是在它退出时；回收之后连记录本身也会被丢弃：

- 子进程退出后先成为 zombie 记录：`pid`/`exitCode`/`termSignal`/`comm`/`argv`
  和父进程 `children` 里的那一项都保留，所以 `wait4(-1)`、`wait4(pid)`、
  `ps`/`top` 与 `/proc/<pid>` 的判定与之前完全一致。**被 `wait4` 回收的那一刻**
  （`pruneReapedProcess()`）该记录从 `host.processes` 和父进程 `children` 里删除：
  此后 `wait4` 仍返回 `ECHILD`（没有可报告的子进程），`/proc/<pid>` 早已不在
  列表里，`kill(pid, 0)` 仍是 ESRCH——guest 可见语义没有变化，只是表不再随命令数
  增长（每个已结束记录回收后仍占 ~1 KB，一个交互会话里曾经只增不减）。
- 记录的 `instance`/`ex`/`start`/`guestMaps`/`memoryExport`、fork/wait/pipe 的
  内存快照以及本节的用量计数会在回收点被丢弃（`retireProcessRuntime()`），这才是
  释放那 ~98 MiB 的时机。vfs 的 cwd 相对路径包装函数刻意放在模块作用域：若它由
  每个进程自己创建，僵尸记录会通过 `vfs.resolve` 的闭包把整个进程上下文（含
  `WebAssembly.Instance` 和线性内存）一直挂住。这个栈里 cwd 是每个进程自己
  `Vfs` 上的字符串，没有 `cwdByPid` 之类的全局表，回收记录就把它一起释放了。
- 未回收的 zombie 仍然可解析：`runWasm()` 返回时 pid 1 就是这种"已退出、未被
  wait"的记录，它保留完整运行时，所以 `wait4` 还能取到状态。

**内存怎么算（`/proc/meminfo`、`free`、`top`、`sysinfo(2)` 的定义）**：不再把
98 MiB 预留当成已用内存，也不再写死 2 GiB 总量（那会让 `free` 报
`used = 100,352 kB × 活进程数`，且总量可能小于已用）：

- 每个活进程**实际占用**（`procfsMemoryBytes()`）= 镜像字节数（`imageBytes`，
  宿主为它加载的 wasm 模块）+ 链接器配置的栈（`stackBytes`，实例的初始
  `__stack_pointer`）+ 堆高水位 `max(brk 已服务跨度 + mmap arena 高水位,
  超出预留的线性内存页数)`。musl wasm32 的 malloc 用
  `__builtin_wasm_memory_grow` 自己扩堆而不走 `brk(2)`，所以最后一项目的是
  真实 malloc 流量；取 max 是为了不把同一页算两次。一个刚启动的 BusyBox 约
  **2.7 MB**，而不是 98 MiB。
- `MemTotal` = 活进程**真实预留**的线性内存之和（`procfsReservedBytes()` =
  该实例 `WebAssembly.Memory.buffer.byteLength`，即镜像页 + 64 MiB headroom +
  32 MiB Asyncify spill，可因 brk/mmap 继续增长）。这是宿主的真实上界，所以
  `MemTotal` 永远 ≥ 其余字段之和；`MemFree` = `MemTotal` − 实际占用，也就是
  **没人碰过的那部分预留**；`MemAvailable` = `MemFree`（这个内核没有可回收页，
  `Buffers`/`Cached`/`Swap` 都诚实地为 0）。观测上：一个进程的会话里 `free`
  显示 total ≈ 98 MiB（100,352 kB）、used ≈ 2.5–2.7 MB、free ≈ 95 MiB，
  `free` 自己作为 fork 出来的子进程会让 total 再叠加一份。
- `/proc/<pid>/status` 的 `VmSize` = 该进程的预留，`VmRSS` = 实际占用；
  `/proc/<pid>/stat` 字段 23（vsize）与 `VmSize` 一致、字段 24（rss 页数）来自
  `VmRSS`，所以 `ps` 的 `VSZ`/`RSS` 两列与 `/proc` 一致；zombie 两者都报 0。

回归门 `node tools/wasm-linux/check-mem-steady.mjs`（`PASS <n> checks`）覆盖：
200 条 `sh -c true` 后每次 `wait4` 回收都把运行时释放回 pid1 基线，且
`host.processes.size` 最终 ≤ 8（实测 1）、回收的记录不在表里、回环 socket
表为 0、可运行队列为 0；`process.memoryUsage().external` 从第一条命令
回收后的稳态基线算起（末值和峰值）增长 ≤ 3 × 102,760,448 B；以及
`MemTotal`/`MemFree`/`MemAvailable` 与上面的定义逐 kB 一致、活进程计费
< 2 MiB 量级。zombie/`wait4`/`$?`/`/proc`/`kill(pid,0)` 契约同时被覆盖。

## 后台任务与信号

`cmd &` 加 `wait` 真的能跑完，不再把会话卡死：

- `sleep 1 & wait` / `true & wait` / 两条后台任务同时存在，`wait` 都返回，
  `$?` 是 0；`wait $!` 返回的正是那个子进程自己的退出码（`sh -c 'exit 7' &`
  + `wait $!` → 7），`$!` 就是 fork 出来的真实 pid（活着时 `/proc/$!` 存在、
  `kill -0 $!` 为 0；被 `wait` 回收后 `kill -0` 报 ESRCH、`/proc/$!` 消失）。
- 曾经的死锁根因有两个，都在 host 侧：ash 的 `waitproc()` 会反复用
  `wait4(-1, WNOHANG)` 轮询，而 host 在"已经没有未回收子进程"的那次调用上返回
  了 0（"有子进程但状态没变"）而不是 `-ECHILD`，于是 ash 认为还有任务在等一个
  永远不会来的 SIGCHLD，在 `wait4` 与 `rt_sigsuspend` 之间空转；
  `rt_sigsuspend` 当时还返回 `-ENOSYS`。现在 `wait4` 无子进程可报告时返回
  `ECHILD`，`rt_sigsuspend` 真正挂起并在信号到达时恢复。
- 跨进程信号投递：`kill <pid> [0|SIGTERM|SIGKILL|...]` 对同会话里活着的其他
  guest 进程是真的（sig 0 只做存在性/权限探测，成功为 0），目标必须是
  `blocked` 状态才可被唤醒投递（`running` 返回 `EPERM`，与"不能在别人执行到
  一半时插入"一致）；`kill -9` 得到 137、`kill`（SIGTERM）得到 143，走的是
  `terminateProcess()` 而不是伪造退出码。
- **没有 shell 的 job control**：这个镜像的 ash 没编译 job control builtin，
  也没有 `jobs` applet，所以 `jobs` 是 `sh: jobs: not found`（127），`kill %1`
  由外部 `kill` applet 处理、无法解析 `%1`（`invalid number`，1）。也没有
  `fg`/`bg`/进程组/`set -m`；需要按 pid 操作。
- 后台任务活得比 shell 久时不会被"顺手杀掉"：父 shell 退出后该记录留在
  `host.processes`（无人 `wait`，所以不被回收），`runWasm()` 立刻返回 shell 的
  退出码、不阻塞会话；此后没有 pump 再推进它，所以它的输出不会出现。页面如实
  呈现这一点（不伪造它的结束状态），下次会话是全新的 guest。
- 回归门 `node tools/wasm-linux/check-job-control.mjs`（`PASS <n> checks`，每个
  场景单独一个子进程，卡死即判 FAIL 而不是挂住整轮）：覆盖 `&`+`wait`、
  `&`+`wait $!`、两条后台任务、嵌套 shell 带后台任务退出、`jobs`/`kill %1`
  的显式失败，以及"后台任务活过 shell"不阻塞且不再运行。

## 网络（仅客户端）

页面里的 guest 有**真实客户端网络**，注入点是 `linux-host.mjs` 的
`options.net`；浏览器侧由嵌套的 `net-worker.bundle.js` 实现：

- TCP client 经 WebSocket relay 转发原始字节（relay 只看到 host/port/字节数，
  不做 TLS 终止）；guest 没有 `listen/accept`，不能当服务端；
- DNS：`/etc/resolv.conf` 指向 `127.0.0.1`，net-worker 拦截 UDP:53 并用 DoH
  JSON 解析（`?doh=` 可覆盖或置空）；主机名路径已真实验收：`getaddrinfo` →
  musl resolver → guest 虚拟 UDP:53 → DoH → relay TCP → guest 内 TLS；
- relay 默认值来自构建期 `config.js` 的
  `window.__B3_DEFAULTS__.relayUrl`（Pages 工作流用 `PAGES_RELAY_URL` 生成，
  线上是公开的 `https://relay.ersunfu.cn/public`，不是 secret）；优先级为
  显式 `?relay=ws(s)://...`（显式空值关闭本次外部网络）> localStorage 保存值
  > `config.js`。页面把 `https://` 归一化成 `wss://`，net-worker 再追加
  `/connect?host=...&port=...`；没有 relay 时网络显式失败，不会静默挂起；
- `wget -O- http://...` 是明文；`wget -O- https://...` 的 TLS 在 guest 内由
  BusyBox 内部 TLS 完成，**不校验证书链**，会打印
  `note: TLS certificate validation not implemented`，不是安全 HTTPS 客户端；
  `curl -sS https://...` 走同一个 `/bin/wget`（wget 兼容子集，不是 libcurl）；
- TLS 随机数来自 `/dev/urandom`：VFS 把 `/dev/urandom`、`/dev/random` 当真实
  字符设备，每次读都取宿主新随机字节；`/dev/null` 读 EOF、写丢弃；
- 只有可 fork 的 `sh-async.wasm` 能跑 HTTPS（TLS 子进程），单进程
  `busybox.wasm` 不行；Node 宿主没有原生 TCP/DNS backend，`options.net` 只是
  注入点。

**它不是什么：**

- 不是官方完整 Alpine，也不是“任意 `apk add` 官方包”的包管理器。它是
  **wasm 基础用户态 + apk-tools + 本地 wasm 仓库**的可验收子集。
- 不是模拟器，没有远程 TTY/后端；`hostExec` 恒为关闭，guest 只有客户端
  socket（relay + DoH），没有 host 进程派生。
- 不是旧的 uya-agent TUI，但页脚有可见的 `agent.html`「uya-agent TUI」链接；
  旧 TUI 页面源码是 `web/index-tui.html`，两者互不影响。

## 文件

| 文件 | 内容 |
| --- | --- |
| `index.html` | TTY 页面（由生成的 `alpine.html` 原样复制） |
| `alpine-page.js` | xterm + 页面侧行编辑/本地回显 + SAB 驱动，暴露 `window.__ALPINE` |
| `alpine-worker.bundle.js` | Worker bundle：entry-worker + fs/process shims + 真实 `linux-host.mjs`/`vfs.mjs` |
| `net-worker.bundle.js` | 嵌套 classic Worker：guest UDP:53 DoH + TCP-over-WebSocket relay，由 TTY Worker 以 `?v=<ASSET_VERSION>` 启动 |
| `tty-layout.mjs` | 页面与 Worker 共用的 SAB 布局（64 B 控制字 + 8 KiB 输入环 + 256 KiB 输出环） |
| `image.json` | 浏览器镜像清单：目录/普通文件/symlink、大小、sha256、apk/repo 元数据 |
| `image/**` | 清单里的普通文件：`bin/busybox`、`usr/bin/apk`、`usr/bin/curl`、`etc/apk/*`、`etc/profile`、`lib/apk/db/*`、`repo/wasm/wasm32/*`、`dev/{null,random,urandom}` 等；applet symlink 不落地，由清单描述 |

`vendor/xterm/`、`coi-serviceworker.js` 与 `config.js` **不在**本目录：
前两者由 `tools/wasm-browser/build-pages.mjs` 从 `web/` 复制到站点根，
Alpine 页面和旧 TUI 页面共用；`config.js` 由同一个脚本按 `PAGES_RELAY_URL`
等 `PAGES_*` 重新生成到站点根（仓库里的 `web/config.js` 只是空 stub）。
Alpine 页面把 `config.js` 里的 `relayUrl` 当作默认 relay（线上是公开的
`https://relay.ersunfu.cn/public`，不是 secret），`?relay=` 与 localStorage
都可以覆盖它；本地部署的空 config 意味着默认仍离线。

当前镜像证据（与当前 `image.json` 一致；BusyBox 为加入新 applet 重建后
`image/bin/busybox` 的大小/sha256 会变化，最终以新的 `image.json` 与
`build-info.json` 为准）：

- `image/bin/busybox`：1556160 B，
  sha256 `10f989c291abe64fed10b6f2a23bed8340bb3b882acb01f12425909bbf7022c9`
- `image/usr/bin/apk`：391404 B，
  sha256 `88a7239783a0bea3186675739b81fe6440fbc8110ad9733119e5d45b3531e494`
  （`apk-tools 2.14.13-r0, compiled for wasm32.`）
- `image/usr/bin/curl`：由 `build-image.sh` 生成的 POSIX sh 前端，大小/sha256
  以 `image.json` 为准（仅改脚本时变化）
- `image/repo/wasm/wasm32/APKINDEX.tar.gz`：308 B，
  sha256 `c4223fdf4412f143b5304cdb3bc3e4478b14054bf0ff4fc9eb8435424fee8360`
- `image/repo/wasm/wasm32/hello-1.0-r0.apk`：3794 B，
  sha256 `791eae1f02c1f185d6b5f3c0c61b1e24805267778da605080203dad80bd89b13`
- `image.json`：48 个 BusyBox applet，`/bin/<applet> -> busybox` 由清单描述；
  `/proc/self/exe` 由 live 进程 `execPath` 解析，不需要镜像 symlink。

## 本地复现

这些文件是从 `tools/wasm-alpine-image/` 和
`tools/wasm-alpine-pages/browser/` 的生成产物复制来的，源头不在本目录维护：

```sh
# 0) 前置：build/wasm-linux/sh-async.wasm 和 build/wasm-apk/apk.wasm
#    已由各自构建脚本生成；缺失时 build-image.sh 会明确失败。

# 1) 生成完整镜像（busybox + /usr/bin/apk + /repo/wasm + apk db/config）
bash tools/wasm-alpine-image/build-image.sh
node tools/wasm-alpine-image/check-image.mjs

# 2) 生成 Worker bundle、浏览器 image.json 和本地 site/
node tools/wasm-alpine-pages/browser/build.mjs

# 3) 用生成脚本把 site/ 资产同步到本目录（不要手工复制）
node tools/wasm-alpine-pages/browser/install-web.mjs

# 3b) 进程/内存回归门（纯 Node，不需要浏览器）：200 条 sh -c true 之后
#     每次 wait4 回收都必须把该进程的运行时释放回 pid1 基线，进程表/回环
#     socket 表不得继续增长，/proc/meminfo 的 MemTotal/MemFree 必须等于
#     上面「进程生命周期与内存」里的定义
node tools/wasm-linux/check-mem-steady.mjs

# 3c) 后台任务回归门（纯 Node）：`cmd &` + wait / wait $! / 两条后台任务 /
#     jobs 与 kill %1 的显式失败 / 后台任务活过 shell；卡死即 FAIL
node tools/wasm-linux/check-job-control.mjs

# 4) 真机（headless Chromium）验收：本地命令行回显 + 真实 guest 输出 +
#    48 applet help + Tab 补全 + 原始字节彩色 ls + ifconfig lo +
#    cd /nonexistent 后 echo alive + cat 被 Ctrl+C 真实终止/`$?=130`/ps 无残留 +
#    空提示符 Ctrl+C 不杀 shell + apk add/hello/info/del + EOF rc=0
node tools/wasm-alpine-pages/browser/check-browser-tty.mjs

# 5) 网络验收：nc + DoH + wget/curl HTTP/HTTPS/DoH 主机名（全部本地 server）
node tools/wasm-alpine-pages/browser/check-browser-net.mjs
node tools/wasm-alpine-pages/browser/check-browser-wget.mjs

# 6) 线上 Pages 验收（部署后、需要公网）：读取站点 config.js、断言公开
#    relay，并在 guest 里真实外部 wget/curl https://example.com/ + ifconfig +
#    ping（/icmp 不可用时打印 SKIP 原因）
PAGES_URL=https://c6lang.github.io/c6os/ \
  node tools/wasm-browser/check-pages-alpine-live.mjs
```

`check-image.mjs` 末行是 `PASS: wasm-linux Alpine image`；
`check-mem-steady.mjs` 末行是 `PASS <n> checks`（进程回收后内存与表都不增长）；
`check-job-control.mjs` 末行也是 `PASS <n> checks`（`&`+`wait` 不再卡死）；
`check-browser-tty.mjs` 末行是 `PASS: wasm-alpine 48-applet apk userland`；
`check-browser-wget.mjs` 末行是
`PASS: wasm-alpine browser wget+curl http+https+dns`（HTTP、HTTPS、curl 和
DoH 主机名都是必需断言）。
脚本会打印完整终端屏幕尾部（包含自己输入的命令行、`[help]`、apk 生命周期）
以及只含 guest 字节的 transcript 尾部。

`check-pages-alpine-live.mjs` 只对真实部署生效：它读取 `/config.js`，断言公开
`relayUrl` 存在、可解析且没有 key/token 字段，随后断言
`status.netBridge.relay` 以 `wss://relay.ersunfu.cn/public` 开头（页面把
https 归一化为 wss，允许尾斜杠差异），再在 guest 里执行
`wget -T 30 -q -O - https://example.com/` 与
`curl -sS https://example.com/`，要求 transcript 出现 `Example Domain`，
且该命令窗口内没有 `bad address` / `can't connect` / `connection refused`；
`ifconfig lo` 断言 127.0.0.1/UP/LOOPBACK/255.0.0.0 且无伪造 `eth*`；
`ping -c 1 127.0.0.1` 在 relay 支持 `/icmp` 时断言真实 RTT 与提示符返回，
否则打印带原因的 SKIP（等待上限约 90 s）。末行
`PASS: live GitHub Pages Alpine TTY` 只代表当次线上验收通过；本文档不预先
声明线上 PASS。

## 接入静态站

`make wasm-pages` / `node tools/wasm-browser/build-pages.mjs` 会把本目录装配到
站点根：`index.html`、`alpine-page.js`、`alpine-worker.bundle.js`、
`net-worker.bundle.js`、`tty-layout.mjs`、`image.json`、`image/**`，同时保留
`agent.html`（旧 TUI，Alpine 页脚链接为 `uya-agent TUI`）、
`tui.js`/worker、`config.js`、`vendor/xterm`、`coi-serviceworker.js` 和
`wasm/*.wasm`。

只检查静态布局（不需要浏览器）：

```sh
node tools/wasm-browser/check-pages-alpine.mjs --root web/alpine
node tools/wasm-browser/check-pages-alpine.mjs --root web/dist
# 末行：PASS: Alpine Pages layout
```

它会校验页面/Worker/tty-layout 的 `ASSET_VERSION` 一致性、嵌套
`net-worker.bundle.js` 的存在/大小/版本引用、镜像里
`image/bin/busybox`、`image/usr/bin/apk`、`image/usr/bin/curl`、`/repo/wasm`
的文件大小/sha256、`etc/apk/arch=wasm32`、页脚 `agent.html` 链接，并通过
本地 HTTP server 取这些路径均为 200。

所有引用都是相对路径，可部署在 `https://<user>.github.io/<repo>/` 项目页
子路径下；Pages 不能发 COOP/COEP，`coi-serviceworker.js` 会在首次访问时补齐
跨源隔离并自动 reload 一次。

## 缓存与版本

Pages 对同名静态资源默认缓存 10 分钟。页面、`tty-layout.mjs` 和 Worker
bundle 必须**同版本**，否则新页面可能配到浏览器缓存的旧 Worker，出现“命令
能输入但根目录为空 / 切换目录失败”这类假故障。

- `alpine-page.js` 顶部的 `ASSET_VERSION` 是唯一版本号（当前 **`17`**）：
  `index.html` 用 `alpine-page.js?v=<版本>`，页面 import
  `tty-layout.mjs?v=<版本>`，Worker 用
  `alpine-worker.bundle.js?v=<版本>`，嵌套 `net-worker.bundle.js?v=<版本>`
  也取同一个值；`check-pages-alpine.mjs` 会强制这些引用一致。
- 任何页面/Worker 行为变更都要 bump `ASSET_VERSION`；只改文档不需要。
- `coi-serviceworker.js` 对受控的导航请求使用 `cache: 'no-cache'`，让新的
  `index.html` 尽快替换旧页面；普通子资源仍按版本化的 URL 正常缓存。
- 若某个已打开的旧标签仍显示旧行为，先硬刷新（Ctrl+Shift+R）再试；新页面
  不会连接旧版本号的 Worker URL。

## 版权与许可证（重要）

上游程序的版权不因编译成 wasm 而改变：`image/bin/busybox`、`/usr/bin/apk`
等是本仓库在上游源码上构建的 wasm 二进制/衍生作品，继续受各自许可证约束。
本镜像是**非官方 Alpine**（not official Alpine; not an official Alpine Linux
release），与 Alpine Linux 项目无隶属或背书关系。

| 组件 | 许可证 |
| --- | --- |
| BusyBox 1.38.0 | GPL-2.0-only |
| apk-tools 2.14.13（含 libfetch） | GPL-2.0-only / libfetch BSD-3-Clause |
| musl wasm32 端口（commit `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f`） | MIT |
| zlib 1.3.2 | Zlib |
| `hello` 1.0-r0 | MIT（包元数据 `L:MIT`） |
| c6 工具链（仅构建期，不进入镜像） | 按上游项目 |
| 页面/Worker 与 `c6os.wasm` | Apache-2.0（仓库 `LICENSE`） |

- 部署站点上的 NOTICE 与许可证全文在 `licenses/`（构建后复制到站点根
  `licenses/`），入口是 [`licenses/NOTICE.md`](licenses/NOTICE.md)。
- 完整合规说明（组件 pin、上游 URL/校验和、GPL-2.0 源码获取、书面 offer、
  法律审查边界）见
  [`../../docs/wasm-alpine-licensing.md`](../../docs/wasm-alpine-licensing.md)。
- GPL-2.0 组件的对应源码 = 上表 pin 的上游 tarball + 本仓库的
  `tools/wasm-linux/build-busybox.sh`、`tools/wasm-apk/build-apk.sh`/
  `pins.env`、patch/compat/EVP shim 等构建脚本。需要机器可读源码副本时，
  通过 <https://github.com/c6lang/c6os/issues> 提出；该书面 offer 自分发
  之日起至少三年有效。
- **本说明不是法律意见**（not legal advice）；商业分发前请做独立法律审查。
- `licenses/` 是站点根静态资产，**不会**写进 guest 镜像清单 `image.json`；
  检查脚本会强制这一点。

## 边界

- 镜像只有清单里的目录、48 个 BusyBox applet、`/usr/bin/apk`、
  `/usr/bin/curl`（wget 兼容子集）和本地 `/repo/wasm`；没有官方 Alpine 包集
  或动态链接器。guest 的网络只是客户端
  （relay + DoH），`apk` 只能管理 wasm32 本地仓库中的包。
- 没有 PTY，也没有 shell 的 job control（没有 `jobs`/`fg`/`bg`/进程组/
  `kill %1`）；`cmd &` + `wait`、`wait $!` 和按 pid 的 `kill` 是真的，见
  「后台任务与信号」。终端三个 std fd 由 `process.stdin/stdout/stderr.isTTY`
  + `TCGETS/TIOCGWINSZ` 模拟，`tcsetattr` 返回 `ENOTTY`（所以回显在页面侧）。
- `/dev/null`、`/dev/urandom`、`/dev/random` 在镜像里只是占位文件；VFS 按
  `DEVICE_NODES` 把它们当字符设备（EOF/丢弃、真实随机字节），不是 memfs 的
  普通文件语义。
- HTTPS 用 BusyBox 内部 TLS 且不校验证书；relay 能看到明文 HTTP 和 TLS 的
  host/port/字节数，这不是匿名或抗审查通道。
- 该预构建镜像的 ash `exit` builtin 会触发 Asyncify 跨 `longjmp` 的 guest
  trap；结束会话请关闭输入（EOF，验证为 `rc=0`）。页面会如实显示错误，不
  伪造成功。
- 本地回显、`[help]` 和 `clear` 都是页面 UI，不是 guest 命令输出；不要据此
  声称镜像里有 `help`/`clear`。`apk`/`ps`/`top`/`free` 则是真实的 guest
  二进制/applet。
- 完整构建/镜像来源说明见
  `tools/wasm-alpine-pages/browser/README.md`。
