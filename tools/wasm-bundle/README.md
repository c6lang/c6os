# wasm tty bundle (T3)

把已经验收的 wasm 产物打成一个可解包直接运行的 tty 包，并提供 Alpine
Docker 镜像路径。这里的 bundle 是 **Node 宿主 + 三份 wasm 载荷**：

- `c6os.wasm`（Linux ABI 垫片，约 156 KB）；
- `uya-agent.wasm`（真实 agent TUI，约 17 MB）；
- `busybox.wasm`（Alpine edge BusyBox 1.38.0，`wasm32-wasip1`，约 366 KB）。

用户解包后得到 `bin/run-tui.sh` 和 `bin/run-busybox.sh`，API key 只从运行时
环境读取，bundle 和镜像里都不含 key。

## 构建

```sh
node tools/wasm-bundle/build-bundle.mjs
```

产物：

- `build/wasm-tty/`（解包目录，脚本带执行位）
- `build/c6os-wasm-tty-<YYYYMMDD>.tar.gz`

脚本会先检查三份输入；`busybox.wasm` 缺失时会调用
`tools/wasm-alpine/build.sh`（设置 `WASM_BUNDLE_SKIP_BUILD=1` 则改为明确报错
并提示命令）。构建末尾会用 `tar -tzf` 校验三份 wasm、两个入口脚本和全部
host 依赖，打印 tar 的 sha256，末行 `PASS: wasm tty bundle built`。

bundle 布局：

```text
bin/run-tui.sh
bin/run-busybox.sh
host/run-agent.mjs  imports.mjs  net-worker.mjs  dns.mjs  tty-input.mjs
host/alpine-run.mjs  alpine-cli.js  alpine-host.js
wasm/c6os.wasm  uya-agent.wasm  busybox.wasm
LICENSE.busybox-wasi
README.md
```

`net-worker.mjs` 是 `imports.mjs` 的运行时依赖（socket/DNS worker），所以也在
bundle 里；`LICENSE.busybox-wasi` 是 BusyBox 宿主代码的 GPL-2.0 文本。

### 对上游 host 的适配（只改副本）

`build-bundle.mjs` 从 `tools/wasm-host/` 和 `tools/wasm-alpine/` 复制 host，
对副本做三处有校验的文本替换（上游目录不动）：

1. `host/run-agent.mjs`：`ROOT` 从“仓库根”改为“bundle 根”（文件从
   `tools/wasm-host/` 挪到 `host/`，上两级变成 bundle 的父目录），并把 kernel
   路径改为 `path.resolve`，因此 `run-tui.sh` 可以传绝对路径。
2. `host/run-agent.mjs`：DNS relay 日志改写到 `TMPDIR`，不在解包目录里生成
   `build/` 目录树。
3. `host/alpine-cli.js`：从 `../src/host.js` 改为同目录 `./alpine-host.js`，
   wasm 路径指向 `../wasm/busybox.wasm`，`time` builtin 重新启动
   `alpine-cli.js`。

如果上游文本发生变化导致替换不再唯一，构建会直接失败，不会静默产出坏包。

## 验收

```sh
# 环境里已有 UYA_AGENT_BASE_URL / UYA_AGENT_API_KEY 时会跑真实 TUI；
# 没有时 TUI 部分打印 SKIP，其余检查照常。
node tools/wasm-bundle/check-bundle.mjs

# 加 --docker：构建镜像并在镜像内跑 BusyBox 冒烟；pull/build 失败报 SKIP。
node tools/wasm-bundle/check-bundle.mjs --docker

# 保留解包目录用于排查。
node tools/wasm-bundle/check-bundle.mjs --keep
```

`check-bundle.mjs` 会解包到 `mktemp -d`，逐项验证：

- 三份 wasm 存在、`\0asm` + version 1、脚本有执行位；
- 全部文件无 `oc_sk_` token、无真实 agent key 赋值、无调用者自己的 key 值
  （`agent.wasm` 内嵌的帮助文本里 `sk-...` 是占位符，扫描器忽略）；
- `bin/run-busybox.sh sh -c 'echo hi | grep hi'` 输出 `hi`，并从另一个 cwd
  调用一次确认不依赖当前目录；
- `Dockerfile` 静态检查（Alpine、apk nodejs、COPY、ENTRYPOINT、无 key）；
- 有 key 时用 `check-tui.py` 在 120x36 pty 里跑 `bin/run-tui.sh`，断言首帧和
  `hi` 的真实回复；出网失败则 SKIP。

成功末行固定为 `PASS: wasm tty bundle`。

## Docker

```sh
# 普通 checkout（build/ 是真实目录）：
docker build -f tools/wasm-bundle/Dockerfile -t c6os-wasm-tty .

# 本仓库的 build/ 常是指向 worktree 外的符号链接；镜像构建需要真实路径的
# 最小上下文：
bash tools/wasm-bundle/docker-build.sh c6os-wasm-tty

docker run --rm -it --env-file ~/opencode-suppurt.conf c6os-wasm-tty
```

镜像基于 `alpine:3.22`，只 `apk add nodejs`，`COPY build/wasm-tty /opt/c6os`
后以 `./bin/run-tui.sh` 为 ENTRYPOINT。api 配置通过 `--env-file` 在运行时
注入，不进入镜像层。`docker-build.sh` 把 bundle 复制到
`build/docker-context/`（gitignored）后构建，避免 symlink 上下文问题。

如果 Docker daemon 拉不到 base 镜像（rootless 代理等），`check-bundle.mjs
--docker` 会打印 `SKIP: docker build (...)`，Dockerfile 本身仍通过静态检查；
不要去改 daemon 代理配置。

## 边界

- 这不是完整 Alpine：BusyBox 固定为 **Alpine edge 1.38.0**（不是 Alpine
  3.22 的 1.37），没有 apk、内核、完整 `/etc`、用户/权限/网络 applet。
- BusyBox wasm 无 fork/exec、无真 signal，管道是全缓冲的顺序执行；只有调用
  时的 cwd 被 preopen。
- `run-tui.sh` 必须在真实 tty（stdin+stdout 都是 tty）里运行；非 tty 会
  `FAIL: ... requires a tty`。
- bundle 不提交进 git：`build/` 已在 `.gitignore`，这里只提交
  `tools/wasm-bundle/` 的源码和文档。