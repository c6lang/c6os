# 页面内 uya-agent 两次大响应后卡死：直接模块 mmap 窗口「只增不复用」（根因实测，修正版）

接 `docs/c6os-uya-agent-multi-comm-hang-design.md`。本文记录该症状（用户报
"讲 3000 字科幻小说 → 2-3 次 API 后卡死"）的**根因实测与修复验收**。本文修正
了第一版判断中的两处错误（见"修正"一节）：根因是**直接模块的 mmap 窗口 bump
分配器从不复用 guest 已经 `munmap` 归还的 run**，与 brk 无关。

## 症状与复现边界

页面（`web/x64-alpine`，真模块路径）里让 mock 模型连续流式输出两次大响应
（每轮 18000 字正文 + 12000 字 reasoning，`finish_reason:"length"`，即
auto-continue），第 2 次响应读完后整个 turn 停在 `⠹ 思考中 · esc 中断`，
45 s 无屏幕变化、无新请求，`--timeout-ms 30000` 也不触发；^C 三次回 shell 后
`echo ALIVE` 正常，即内核/其他进程仍活。

对照（同一探针）：单次大响应 + 小收尾 **COMPLETED**；小续写（600 字 × 5 轮）
**COMPLETED**；两次大响应 **FROZEN**（多轮稳定复现）。

## 实测证据（临时 trace 已全部回退，未进产品代码）

1. **网络路径是干净的**：每次连接 worker 递送 `118187 B / 154 次 read`，mock 的
   `replyBytes = 116931`，差额是 chunked 分帧；没有 `-EAGAIN`，没有提前 EOF，
   最后 `close fd=7` 是 guest 自己调的。
2. **第 2 个响应确实被解析并渲染**（转录出现第二轮正文前缀 `PART2-2`），随后才停。
3. **卡死态不阻塞在任何 fd 上**：`poll(fd 0, POLLIN, tmo=0)` + `close(5)` +
   `nanosleep(50ms)` 循环；全程 **0 次** `epoll_ctl(233)` / `epoll_wait(232)`
   （只有两次 `epoll_create1`）；没有第三次 `connect`；没有 `-ENOSYS`
   （除启动时一次 `futex(202) = -38`）。
4. **失败点是 `mmap` 返回 `-ENOMEM` 并被无限重试**：

   ```
   [mmapfail] len=54080 rc=-12 span=16777216 host=15843328
              mmapAt=32563904 memBytes=41025536
   ```

   `mmapAt` 已撞到 `host+span = 32620544`：16 MiB 的 mmap 窗口用完了。
5. **guest 释放得很好，是宿主没有复用**（整轮统计）：

   | 项目 | 次数 | 字节 |
   | --- | --- | --- |
   | `mmap(9)` | 700 | 14,439,248（13.8 MiB） |
   | `munmap(11)` | 618 | 12,147,472（11.6 MiB） |
   | 归还段与发放段精确匹配 | **618 / 618** | — |

   峰值存活量 ≈ `mmap - munmap` ≈ **2.3 MiB**，而窗口是 16 MiB。也就是说
   **窗口是被"累计"填满的，不是被"存活"填满的**：`directWindowAlloc()` 只把
   `mmapAt` 往上推、从不回收，618 次 `munmap` 在宿主侧没有留下任何痕迹
   （`case 11` 对直接模块直接 `return 0n`）。
6. 窗口几何（启动日志实测，8 行 window table）：

   ```
   k4(brk) @0x4000000 +0x400000  /host0x10000   # guest 64 MiB, 4 MiB, host 64 KiB
   k3(mmap)@0x80000000+0x1000000 /host0x68d000  # 16 MiB 窗口
   ```

## 修正（第一版判断错在哪）

- **"guest 从不 munmap"是错的**：那是 grep 统计了 `syscall_11`，而
  `normName(11)` 打印的是 `munmap`。本次逐调用统计：618 次、11.6 MiB、
  618/618 与宿主发放的 run 精确对齐。**munmap 回收就是充分且干净的杠杆。**
- **"brk 窗口落在模块内存之外、所以分配器只能用 mmap"也是错的**：
  `k4` 的 host 偏移只有 `0x10000`（64 KiB），窗口 `size` 4 MiB，整段都在当时
  39 MB 的模块内存里；guest 也确实调了 `brk`（`brk(0)=67108864`、
  `brk(67112192)=67112192`），之后自己不再用 brk（只用了 4 KiB）。
  **因此"给 brk 窗口补真实内存（memory.grow）"对本 workload 是 no-op**：
  既不改变分配器的选择，也不改变窗口被填满的事实，却会把镜像/每进程快照
  （`[x4d] fork … snapshot=27918336B`）撑大。本次**没有** land 任何 brk 侧改动。

## 修复（已合入）

mmap 窗口侧的"归还 + 复用"：

- `directWindowRelease(table, addr, len)`：校验范围（只接受窗口发放过、且不超过
  `mmapAt` 的段），对已 free 段做区间相减（重复 `munmap` 不会把同一段发两次），
  相邻段合并。
- `directWindowFit` / `directWindowTakeFree`：纯函数首次适配 + 提交；无 hint 的
  `mmap` 先复用 free list，再 bump；hint 仍按指定地址分配。
- `directMmap`：提交 fit、清零复用段（`mmap(2)` 承诺零页）、`mmapAt` 不回退。
- syscall `case 11`：调用 `directWindowRelease` 并返回 0；`case 10`（`mprotect`）
  仍是 no-op。`_readWindowTable` 增加 `mmapFree: []`（每进程独立）。

**该修法不增长任何内存**：不调用 `memory.grow`、不改窗口尺寸，所以
`snapshot=` 字节与页面 RSS 不受影响——这正是它优于"brk/窗口扩容"的原因，
也满足"重复多轮大响应后页面内存有界"的要求。本 workload 的 618 次归还全部是
精确 run，首次适配即可满足；峰值存活 2.3 MiB，16 MiB 窗口有 7 倍余量。

提交：`729288a4`（与 fork-replay 接收负载修复同一提交；`3f8fa592` 为每进程
yield-re-entry 快照释放）。

## 验收（合并树 729288a4）

浏览器探针 `/tmp/c6os-probe`（`C6OS_REPO` 指向工作树；mock 模型
`127.0.0.1:8090`；chromium headless）：

- **用户场景**：`C6DIAG_MODE=length C6DIAG_PARTIAL_CHARS=18000
  C6DIAG_REASON_CHARS=12000` → **5/5 `VERDICT=COMPLETED`**；每轮 turn 内
  4 个模型请求（第 2/3 个是 19–29 万字节的累计回包），日志无 `[mmapfail]`，
  屏幕尾部含 `TAIL-OK`（探针的 COMPLETED 判定条件）。
- **控制组**：`tools`（HTTPS 工具环 + DNS）COMPLETED，mock 命中 4 次；
  小续写（600 字 ×5）COMPLETED，5 次；单次大响应（`C6DIAG_LENGTH_ROUNDS=1`）
  COMPLETED，3 次。
- **修复前后对照**：pre-fix 同一 length 命令 5/5 FROZEN（2 个请求、
  `[mmapfail] … rc=-12`）；post-fix 5/5 COMPLETED。
- **Node 门禁**：`agent-continue-loop`（pre-fix 红：3 个 incomplete 后第 4 个
  POST 永不出现；post-fix 绿 22–27 s）、`agent-fork-memory` 6.8 s、
  `agent-dns-fork-replay` 17.6 s，旧 11 套件全绿。

## 回归测试

- `agent-continue-loop` 已入 CI（`tools/ci/run-node-suites.mjs`，注册在
  `agent-net` 条目之后），覆盖同一失败类：mock HTTPS 端点对前 3 个 turn 请求
  回 `response.incomplete`（`max_output_tokens`），断言第 4 个 POST 仍到达、
  携带半成品与"继续"标记、回复渲染到 TUI（`CONT-OK`）且 90 s 内完成。
- 浏览器大流场景仍以 `/tmp/c6os-probe` 手工验收（需要 chromium），未入 CI。

## 复现命令

```sh
cd /tmp/c6os-probe
C6OS_REPO=<repo> \
C6DIAG_MODE=length C6DIAG_PARTIAL_CHARS=18000 C6DIAG_REASON_CHARS=12000 \
MOCK_GAP_MS=0 C6OS_LOG_DIR=/tmp/c6os-probe/logs C6DIAG_RUN_MS=180000 \
timeout 400 node probe-browser.mjs
# 未修：VERDICT=FROZEN（2 个请求）+ 页面日志 [mmapfail] … rc=-12
# 修好：VERDICT=COMPLETED（4 个 turn 请求，屏幕出现 TAIL-OK），无 [mmapfail]
```

## 关联修复

- fork replay 的接收负载：`rec.rx`（`filledBuffers` 记录的 recvfrom/recvmsg
  数据），见 `agent-dns-fork-replay`；修复前 HTTPS 工具环在 fork 处
  `fork replay … diverged`（DNS 应答重放为空）→ 子进程不 execve、父进程自旋。
- 每进程 yield-re-entry 快照：`_retireProcessMemory`/`_runExec`/退出路径释放
  `_initialSnap`，见 `agent-fork-memory`；修复前每个 tool round 净增 ~30.6 MB
  镜像、RSS 728→1258 MB、请求间隔 7.3/33.1/95.8 s。
