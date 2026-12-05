# x64-alpine 页面加载进度（web/x64-alpine）

> 状态：已实现并通过 `tools/wasm-browser/check-load-progress.mjs` ·
> 相关：[x64lang-alpine-on-c6os.md](x64lang-alpine-on-c6os.md)、
> [x64lang-page-perf.md](x64lang-page-perf.md)、
> [c6os-wasm-alpine-tty.md](c6os-wasm-alpine-tty.md)

页面 `/x64-alpine/index.html` 要下载并实例化约 35 MB 资源（内核 wasm、11 MB
BusyBox wasm、15.8 MB gz 的 uya-agent、8.3 MB 磁盘镜像 + 清单）。在本机
localhost 上这需要约 1.2 s，在真实链路上是几十秒。之前这段时间只有一个空
终端。本设计给它一个**诚实的**进度面：每个资源的字节数、百分比、阶段名和
耗时。

## 1. 阶段与资源

阶段固定按顺序推进（`LOAD_PHASES`，`data-phase` 与 `__C6OS_load.phase`
同步）：

| id | 用户看到的文字 | 类型 |
|---|---|---|
| `prepare` | 准备 (net bridge) | spinner |
| `kernel` | 内核 (c6os.wasm) | 字节进度 |
| `kernel-compile` | 编译内核 | spinner + 实测 ms |
| `guest` | 客户机 (busybox wasm) | 字节进度 |
| `guest-compile` | 编译客户机 | spinner + 实测 ms |
| `image` | 镜像 (image.bin/manifest) | 字节进度 |
| `instantiate` | 实例化 | spinner + 实测 ms |
| `shell` | 启动 shell | spinner，到首字节结束 |

资源行（`LOAD_ASSETS`）：`kernel`、`guest`、`agent`（uya-agent gz）、
`agent-inflate`（解压后的字节）、`manifest`、`image`。前六个是预建行；
未知 id（测试用的 `probe`）在第一次出现时按需建行，样本不会被静默丢弃。

## 2. 测量规则（不编造百分比）

`streamFetchBytes()` 用 `fetch` + `res.body.getReader()` 逐块累加：

- **确定型**：`Content-Length` 存在，且收到的字节数不超过它 →
  `% + MB/MB + 平均 MB/s`；
- **不确定型**：没有 `Content-Length`、收到的字节数超过它（浏览器透明解压
  的 gzip、chunked、被 service worker 重新打包的响应）→ 只显示“已 X MB ·
  速率”，**没有任何百分比**；`measured: false` 会一直带到
  `__C6OS_load`；
- **完成但不可测**：不显示百分比，显示“已接收 · 完成 · ms”；只在“完成了
  且确实可测”时才补满进度条；
- gzip 资源在页面内用 `DecompressionStream` 解压，进度按解压后字节计，
  期望总量取 gzip 尾部 ISIZE（`gzipIsize()`，只在合理时采用）。

编译/实例化不可观测，所以它们只报“进行中…”和**实测**耗时，没有假进度。

## 3. 结构

- `index.html` 里是**静态骨架**（`#boot-loader` + `.boot-box/.boot-head/
  .boot-phases/.boot-assets/.boot-foot`），因此第一帧就有进度面，不需要等
  任何模块下载。测试断言首帧 `#boot-loader` 可见。
- `worker.js` 负责下载与解压：`fetchAsset(id,url,phase)` 流式取字节，节流
  （≥80 ms）后 `post({type:'asset',…})`；结束时 `flush` 最后一帧，避免排队
  的中间样本把 `done` 覆盖回去。`measurePhase()` 给编译/实例化计时。
- `page.js` 只做渲染：`LoadProgressUi` 收到样本后置脏，**每帧最多一次 DOM
  写 + 一次 `_publish()`**（rAF，250 ms 兜底定时器）。`data-phase` 在每次
  阶段切换时同步写一次（整个启动约 10 次），因为 1–2 ms 的编译阶段会和
  邻居共用一帧，只靠每帧刷会把它跳过。
- `window.__C6OS_load` = `{ phase, phaseLabel, phases[], assets[{id,label,
  url,loaded,total,measured,done,ms,rate,status}], error, visible,
  startedAt, elapsedMs, updatedAt }`，每帧重建，绝不每块重建。
- 终端在启动完成前不可用：`term.onData` 在 `bootDone` 之前直接返回，启动
  完成才 `term.focus()`。

## 4. 失败与重试

下载失败 → 覆盖层留在原地，显示**失败 URL**、HTTP 状态/网络错误、哪个
资源，并给出“重试”按钮；`data-phase=error`。重试只重跑那一个 fetch
（page → worker `{type:'retry',id,url}`），不重启整个引导；worker 停在
`waitForRetry()` 上等这次重试，成功后继续原来的阶段序列。COOP/COEP 路径
（`coi-serviceworker.js` 注册 → 重新加载隔离文档）没有被改动：骨架在
HTML 里，隔离前的文档和隔离后的文档都能显示它。

## 5. 实测（本机 Chromium 139，4 MB/s 服务端限速）

| 阶段 | 耗时 | 字节 |
|---|---|---|
| `prepare` | 0 ms | — |
| `kernel` | 124 ms | 540161 B（= 真实 Content-Length） |
| `kernel-compile` | 2 ms | — |
| `guest` | 4268 ms | 11060056 B + agent 15769072 B（并行）/ 解压 172940902 B |
| `guest-compile` | 12 ms | — |
| `image` | 1931 ms | 71879 B + 8297278 B |
| `instantiate` | 132 ms | — |
| `shell` | 112 ms | 首个提示符 |

- 冷启动（首访，含一次性 COI service worker 重载）：**7.14 s**；
  热重载：**6.93 s**；不限速热加载：**1.23 s**，覆盖层可见 1.04 s。
- 进度开销（A/B 同一 origin、同一热 service worker，`?noprogress=1` 为
  对照）：on 1229 ms / off 1224 ms → **+0.25 %～0.4 %**（上限 5 %）。
- 不确定型路径（2 MiB chunked，无 `Content-Length`）：中途样本
  `measured:false`、`indet` 进度条、宽度为空、文本 `64.0 KB 已接收 ·
  12.5 MB/s`（无 `%`）。

## 6. 测试

```sh
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist
node tools/wasm-browser/check-load-progress.mjs
# 可选：--throttle-bps 1000000 / --no-throttle / --repeat 5 / --cdp-throttle
```

`check-load-progress.mjs` 自带一个 Pages 形状的静态服务器（`/c6os` 前缀、
无 COOP/COEP，因此页面必须靠 `coi-serviceworker.js` 变隔离），默认按
4 MB/s 给每个响应节流，这样字节计数真的能观察到；`--cdp-throttle` 会额外
打开 CDP 的 `Network.emulateNetworkConditions`，但 dedicated worker 的
fetch 不保证继承它，所以确定性路径是服务端限速。

它断言：首帧覆盖层可见；`data-phase` 顺序 `prepare→kernel→kernel-compile
→guest→guest-compile→image→instantiate→shell→ready`；内核
`loaded == total == 真实 Content-Length` 且有中间样本（真流式，不是最后
一次性打点）；覆盖层结束后隐藏、`data-phase=ready`、键盘 `echo hi` 得到
guest 输出；热重载不比冷启动慢且不闪（可见 ≥150 ms 或 ≥ 时长一半）；404
时显示 URL+状态、终端仍不可用、点“重试”后恢复并跑通 `echo retry-ok`；
chunked 响应走不确定型；以及进度开销 < 5 %。

页面上的开关（也是测试钩子）：

- `?noprogress=1`：不显示样本（A/B 对照），启动本身不变；
- `?fail=<asset id>`：该资源第一次改请求
  `./__load-progress-404__/<id>.bin`（必然 404），重试时回到真实 URL；
- `window.__C6OS.load.state()` / `.retry(id)` / `.fetchProbe(url)`：
  快照、手动重试、跑一次任意 URL 的流式测量（用于不确定型）。

## 7. 已知限制

- 编译阶段无法细分（wasm 编译是一次调用），只能给实测总 ms；
- 浏览器透明解压的 gzip 响应没有可信的“压缩前大小”，这类资源天然属于
  不确定型；
- 覆盖层不做人为最短显示时间：热加载本来就要 1 s 以上，强制延时只会拖慢
  首个提示符。