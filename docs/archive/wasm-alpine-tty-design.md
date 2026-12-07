> **已归档（2026-12-07）**：本文件描述的是wasm32 Alpine + xterm.js TTY 的打包设计，现行文档是 [web/alpine/README.md](../../web/alpine/README.md)。

# Alpine 用户态 wasm + uya-agent TTY 打包设计

## 目标

1. 把 Alpine 用户态的核心 BusyBox 源码（Alpine edge 的 1.38.0，即
   `busybox-1.38.0`）重编为 `wasm32-wasip1`，得到一个能在 tty/Node 里跑的
   `sh` + 常用 applet（无 fork/exec 的原生子集，不是完整 Alpine 包）。
2. 把 `uya-agent.wasm`（+ `c6os.wasm`）和 BusyBox wasm 打成一个可分发
   bundle，用户在 tty 里直接运行：既能在 BusyBox wasm 的 shell 里用
   `uya-agent` 命令，也能直接 `run-tui` 进 agent TUI。
3. 提供 `docker run -it` 的 Alpine 镜像打包路径（镜像里是 Node 宿主 +
   wasm 载荷；不是把 Alpine 的 x86 ELF 直接当 wasm 跑）。

## 关键事实（已在本机验证）

- BusyBox 1.38.0 在 wasi-sdk 29 下可编成 `wasm32-wasip1`，产物约 366 KB；
  `node bin/cli.js sh -c 'echo hi | grep hi'` 已跑通（fork-free 的 ash +
  host pipe bridge）。
- `uya-agent.wasm` 是 Windows funnel 生成的：TUI 的终端探测/读取/尺寸走
  `uya_win_prepare/read/size/is_console/timer_period` 这组宿主 import；
  `tools/wasm-host/run-agent.mjs` 里目前是 stub，所以只能跑 `hi`，不能在
  tty 里跑 `--tui`。
- c6os.wasm 导出 `c6os_init/run/module_load/start/step` 与 `lx_syscall_wasm`；
  Node 宿主已能加载 17 MB agent 并跑真实 `hi`。

## 分解

### T1：Node TTY runner（`tools/wasm-host/run-agent.mjs --tui`）

- 新增 `--tui`/`-t` 参数；agent argv 改成 `['uya-agent','--tui']`，headless
  仍为 `['uya-agent','hi']`。
- 实现 agent 的 Win32 console imports：
  - `uya_win_prepare`：stdin 是 tty 时切 raw mode，返回 1；否则 0。
  - `uya_win_is_console`：同上。
  - `uya_win_size(outPtr)`：写 `int32 cols @0`、`int32 rows @4`，有界检查。
  - `uya_win_read(bufPtr, cap, timeoutMs)`：从 stdin 读入 agent 线性内存；
    >0 字节 / 0 EOF / -1 本轮无数据；尊重 timeout。
  - `uya_win_restore`：恢复 tty；`uya_win_timer_period` 16；clip 全 0。
- 读 stdin 不能在主线程阻塞（wasm TUI 会同步跑），用 worker thread +
  SharedArrayBuffer 环：worker 用 `fs.readSync(0,...)` 读、写环、`Atomics.notify`；
  主线程 `Atomics.wait` 到数据或 timeout。
- SIGINT/SIGTERM/进程退出时恢复 tty、终止 worker；不打印 API key。
- 验收：PTY 里启动后看到 TUI 首帧（Chat/model/workspace），输入 `hi`+回车
  得到真实回复；`--tui` 下无 `hi` 自动请求。

### T2：BusyBox wasm（Alpine edge 1.38.0）

- `tools/wasm-alpine/`：固定版本/校验和的构建脚本
  - wasi-sdk 29（或已安装的 `WASI_SDK_PATH`）+ busybox 1.38.0；
  - 应用 `busybox-wasi` 的 WASI Preview 1 补丁（ash fork-free、host pipe、
    host builtin 等）与 shim；
  - 产物 `build/wasm-alpine/busybox.wasm`（366 KB）。
- `tools/wasm-alpine/run.mjs`：Node WASI host + host bridge，支持
  `sh -c`、管道、重定向、常用 applet。
- 验收：`node tools/wasm-alpine/run.mjs sh -c 'echo hi | grep hi'` 输出 `hi`；
  `echo one | awk ...`、`sed` 至少一组；不在 tty 时也能脚本化运行。
- 边界：无 `fork/exec`、无 signal、无 socket 的 applet（`ping`、`apk`、外部
  命令）不支持；`ash` 通过 host pipe bridge 支持管道/命令替换。

### T3：bundle 与 Docker

- `make wasm-tty-bundle`（或脚本）生成
  `build/wasm-tty/c6os-wasm-tty-<date>.tar.gz`，包含：
  `wasm/c6os.wasm`、`wasm/uya-agent.wasm`、`wasm/busybox.wasm`、
  `bin/run-tui.mjs`（agent TUI）、`bin/busybox-cli.mjs`（shell）、
  host `.mjs` 依赖、`run.sh`、`README.md`。
- `run.sh`：tty 下默认进 BusyBox `sh`；`uya-agent` 命令走 agent TUI；
  环境变量由用户 `source ~/opencode-suppurt.conf` 或 `--env-file` 提供。
- Alpine Dockerfile：`FROM alpine:<当前稳定>` + apk nodejs + bundle；
  `docker run --rm -it --env-file ~/opencode-suppurt.conf <tag>` 进 tty。
  （镜像只是宿主；wasm 载荷在镜像内。）
- 验收：解包后 `./run.sh` 在 PTY 里能进 shell；`uya-agent --tui` 能出首帧并
  回 `hi`；镜像同理。

## 验收命令

- `make check-wasm-tty`：PTY 下跑 `uya-agent.wasm --tui`，断言首帧 + `hi`
  真实回复；无出口时 SKIP。
- `make check-wasm-alpine`：构建/运行 BusyBox wasm，断言 shell 管道输出。
- `make wasm-tty-bundle`：产物存在、不含 key、包含三份 wasm。
- `docker build` + `docker run -it` 手动冒烟（有 docker 时）。
- 全程 `make check-wasm-secrets` 为 PASS。

## 风险

- Win32 console shim 的阻塞读/超时/恢复 tty 是主要不确定点；先做最小
  PTY harness，失败就退化为“BusyBox tty + agent 非交互 hi”，并明确报告。
- BusyBox 1.38 与 Alpine edge 同步，但不是 Alpine 3.20/3.22 的 1.36/1.37；
  版本在 README 写死，不冒充完整 Alpine。
- 无 fork/exec：依赖外部进程的 applet 不可用；ash 的管道靠 host bridge。
- 17 MB agent 首载/内存较大；Docker 镜像体积约 50 MB。
- API key 绝不能进 bundle/镜像层；只在运行时 env/localStorage。