# 文档归档索引

这里存放**不再代表当前实现**的文档：写过、有用过、现在已经过期。归档不是删除——
历史结论、测量数字和踩过的坑仍然可以查，但**读之前必须知道它已过期**。

## 归档判定（三条，满足任意一条就归档）

1. **快照类**：`FINAL-STATUS`、`ACCEPTANCE-READY`、各种 `*-DONE-STATE`、
   `*-HANDOFF`、任务派发包、评审日志。写下的那一刻就是它的峰值，之后只会越来越旧；
   它们描述的是「某天的状态」，不是「现在的规则」。
2. **已被取代**：同一主题有了新的现行文档（或实现已落地、设计文档被 PROVENANCE /
   代码注释取代），旧文只在追溯时有用。
3. **主体已不存在**：文中引用的路径、脚本、开关、API 在仓库里已经找不到，或该平台/
   阶段已经退役。

**不归档**的三类：被代码/测试/README 引用的（load-bearing，先改引用再谈归档）；
唯一描述某个仍在运行的主体的文档；`docs/PROVENANCE.md`（构建来源凭据，永远在根上）。

## 归档规则（移动文档时必须同时做）

- 文件移进 `docs/archive/`，**不保留**原路径；在本文的表格里登记：原路径、归档日期、
  取代它的现行文档。
- 文件顶部加一行 `> **已归档（YYYY-MM-DD）**：本文件描述的是 <旧状态>，现行文档是
  [<路径>](<相对路径>)。`——归档文件的第一行必须让人立刻知道它过期。
- 更新所有引用：`grep -rn "docs/<原文件名>"`（代码、README、其它文档、测试注释），
  把引用改到新路径或改成现行文档。**引用没改完不算归档完成。**
- 一个主题只留一份现行文档；如果两份都还有用，先合并再归档旧的。

## 索引

| 原路径 | 归档日期 | 取代它的现行文档 | 归档理由 |
|---|---|---|---|
| `docs/FINAL-STATUS.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | ESP32-S3 WiFi 阶段收尾的状态总账快照，写的是「那天的状态」；无任何引用 |
| `docs/ACCEPTANCE-READY.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 验收就绪快照（`c91bab8` / 2025-12-04），前提「只卡在那台 AP」已不成立；无引用 |
| `docs/PP-TASK-DISPATCH.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 一次性反汇编核对 + 任务派发包，任务已结束；无引用 |
| `docs/WIFI-HANDOFF.md` | 2026-12-07 | `docs/wifi-summary.md`、`docs/wifi-plan.md`、`docs/xtensa-preempt-refactor.md` | 160 轮排查的接手文档，细节可查但「现状/下一步」过期；无引用 |
| `docs/BUILD-RECIPE.md` | 2026-12-07 | `Makefile` 的 `wifi:` 目标、`tools/build-wifi.sh` | 冻结的 /tmp 构建脚本副本；现行构建是 make wifi / tools/build-wifi.sh |
| `docs/security-review.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 基线 rtos-c6@57b9ce3 的评审记录，内核已前进；无引用 |
| `docs/s3-acceptance.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 自述「本轮收工快照」，只描述当天状态；无引用 |
| `docs/RTOS-FOUNDATION-PLAN.md` | 2026-12-07 | `Makefile`（`S3_SHIM_ABI ?= windowed`） | 重构计划已落地（Makefile:27 S3_SHIM_ABI ?= windowed）；无引用 |
| `docs/RX-STALL-AND-CH13.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 「未决」WiFi ch13 排查日志，无结论；无引用 |
| `docs/AP-SWAP-FALLBACK.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | AP（weforpay.com）已不在空口，回退流程只剩历史价值；无引用 |
| `docs/microkernel-discussion.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 讨论记录，结论「可以实现，但不采用」；无引用 |
| `docs/liteos-s3-port.md` | 2026-12-07 | `docs/liteos-comparison.md` | 对比基线的进展日志，现行对比结论在 docs/liteos-comparison.md；无引用 |
| `docs/WPA2-SUPP-PLAN.md` | 2026-12-07 | `port/s3/wpa_supp.c`、`port/s3/wpa_crypto.c` | 设计已落地为 port/s3/wpa_supp.c + wpa_crypto.c；无引用 |
| `docs/wasm-alpine-tty-design.md` | 2026-12-07 | `web/alpine/README.md` | 设计已落地为 /full/ 备用页，现行文档是 web/alpine/README.md；无引用 |
| `docs/wasm-alpine-full-userland-plan.md` | 2026-12-07 | `docs/x64lang-alpine-on-c6os.md` | wasm32 userland/apk 计划；实际落地的是 x64 路线（web/x64-alpine）；无引用 |
| `docs/wasm-alpine-network-plan.md` | 2026-12-07 | `web/alpine/README.md` | N0 设计已落地为 web/alpine/net-worker.*；无引用 |
| `docs/wasm-linux-abi-gap-matrix-r2.md` | 2026-12-07 | `docs/wasm-linux-abi-coverage.md` | 一次性只读审计（R2），现行清单是自动生成的 coverage；无引用 |
| `docs/wasm-linux-v4-gap-report.md` | 2026-12-07 | `docs/wasm-linux-abi-coverage.md` | 滚动缺口报告，被自动生成的 wasm-linux-abi-coverage.md 取代；无引用 |
| `docs/x64lang-s3-32bit-mmu.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | S3 32 位 MMU 移植预算，从未实现；无引用 |
| `docs/x64lang-s3-demand-paging-aot.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | S3 demand-paging / AOT 可行性笔记，从未实现；无引用 |
| `docs/x64lang-esp32s3-linux-abi.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 自述 Not implemented 的可行性笔记；无引用 |
| `docs/x64lang-memory-bench.md` | 2026-12-07 | `docs/x64lang-page-perf.md` | 2026-12-03 的测量计划，实测数字在现行性能文档里；无引用 |
| `docs/x64lang-network-plan.md` | 2026-12-07 | `docs/x64lang-build-speed.md`、`docs/x64lang-soft-mmu-page.md` | 40 行计划，被 build-speed / soft-mmu 文档取代；无引用 |
| `docs/x64lang-top-oom-fix.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 已修 bug 的复盘（mremap / 部分 munmap）；无引用 |
| `docs/x64lang-wasm-backend-estimate.md` | 2026-12-07 | `docs/x64lang-wasm-backend.md` | 实现前估算；后端已落地并有实测（x64lang-wasm-backend.md）；无引用 |
| `docs/PHY-ANALOG-I2C-DIFF.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 一次性 regi2c 寄存器差分取证；无引用 |
| `docs/refs/how-others-do-xip.md` | 2026-12-07 | `docs/refs/cache-error-observability.md` | IROM/XIP 问题已解决，调研只剩历史价值；无引用 |
| `docs/refs/xip-startup-sequence.md` | 2026-12-07 | `docs/refs/cache-error-observability.md` | 同一已解决的 IROM/XIP 问题，启动序列分析；无引用 |
| `docs/agent-shell-bridge-design.md` | 2026-12-07 | `docs/x64lang-page-pty.md` | wasm32 时代的 R9 设计，现行等价物是 /tty + pty；无引用 |
| `docs/c6os-x4d-followups.md` | 2026-12-07 | `docs/c6os-x4d-real-process.md` | 遗留项追踪表；这条路径已落地（c6os-x4d-real-process.md）；无引用 |
| `docs/busybox-alpine-report.md` | 2026-12-07 | `docs/parity.md` 与 `make check-linuxabi-all` | 304-applet 报告，被 405-case 的 parity.md 与 check-linuxabi-all 取代 |
| `docs/c6os-wasm-alpine-tty.md` | 2026-12-07 | `docs/x64lang-page-pty.md` | 自述「historical，已被取代」的 wasm32 设计 |
| `docs/c6os-linux-abi-real-network.md` | 2026-12-07 | `docs/c6os-linux-abi.md` | 一次性的真网络验收记录（2026-12-03） |
| `docs/IDF-GROUND-TRUTH.md` | 2026-12-07 | `docs/refs/cache-error-observability.md` | 一次性 IDF 参考测量，IROM 问题已解决 |
| `docs/EB-LEAK-FIX.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | §4484 ebuf 泄漏修复设计，修复已完成 |
| `docs/design/rt-o1-latency-review.md` | 2026-12-07 | `docs/design/rt-o1-latency.md` | 设计评审记录，现行设计见 docs/design/rt-o1-latency.md |
| `docs/design/rt-o1-latency-todo.md` | 2026-12-07 | `docs/design/rt-o1-latency.md`、`kernel/task.c6` | 施工清单，已落地到 kernel/task.c6 |
| `docs/xtensa-preempt-refactor.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | 重构已落地，1686 行分析只剩历史价值 |
| `docs/refs/idf-reference-app.md` | 2026-12-07 | `docs/refs/cache-error-observability.md` | 二分 IROM 问题的基准 app；问题已解决 |
| `docs/wasm-browser-design.md` | 2026-12-07 | `web/alpine/README.md`、`docs/wasm-browser.md` | B0–B4 设计稿，现行页面文档是 web/alpine/README.md |
| `docs/wasm-alpine-network-tools-plan.md` | 2026-12-07 | `web/alpine/README.md`、`tools/ws-relay/PROTOCOL.md` | wasm32 网络工具计划，现行页面文档是 web/alpine/README.md |
| `docs/pages-defaults-design.md` | 2026-12-07 | `docs/wasm-alpine-pages-design.md` | 预置 relay 设计；现行页面说明见 wasm-alpine-pages-design.md |
| `docs/x64lang-software-mmu-cost.md` | 2026-12-07 | `docs/x64lang-soft-mmu-page.md` | 代价分析（2026-12-03），落地与量化见 x64lang-soft-mmu-page.md |
| `docs/x64lang-wasm-mmu-opt.md` | 2026-12-07 | `docs/x64lang-soft-mmu-page.md` | 优化计划（2026-12-03），已落地并量化 |
| `docs/x64lang-c6os-integration.md` | 2026-12-07 | `docs/x64lang-c6os-contract.md` | 草案 v2，被 x64lang-c6os-contract.md 取代 |
| `docs/wasm-guest-linker-feasibility.md` | 2026-12-07 | `docs/wasm-linux-alpine-v4-design.md` | 只读可行性调查；V4 现行设计见 wasm-linux-alpine-v4-design.md |
| `docs/x86-to-wasm-aot-feasibility.md` | 2026-12-07 | `docs/x64lang-wasm-backend.md` | spike 结果已变成直出后端（x64lang-wasm-backend.md） |
| `docs/wasm-linux-abi-gaps.md` | 2026-12-07 | `docs/wasm-linux-abi-coverage.md` | 自述「2026-11-30 快照」；现行清单由 wasm-linux-abi-coverage.md 生成 |
| `docs/linux-abi-osal-design.md` | 2026-12-07 | `docs/linux-abi.md` | 设计稿未施工（abi/x86_64-linux 从未创建） |
| `docs/linux-abi-portable.md` | 2026-12-07 | `docs/linux-abi.md`、`docs/linux-abi-complete.md`（§6 设备对象设计保留供 G 线引用） | 多架构 personality 从未落地；§6 设备对象设计仍被 G 线复用 |
| `docs/maixcam-bringup.md` | 2026-12-07 | `docs/linux-abi.md` | SG2002/C906 计划，仓库里没有 port/sg2002 |
| `docs/c6os-guest-abi-spec.md` | 2026-12-07 | `docs/c6os-linux-abi.md` | 规范草案，现行规范文本是 c6os-linux-abi.md |
| `docs/x64lang-s3-native-agent.md` | 2026-12-07 | 仓库根 `README.md` 文档表 | S3 native agent 计划，未实现 |

## 现行文档入口

现行文档见仓库根 `README.md` 的文档表与 `docs/` 顶层；本目录不再维护「现行清单」，
避免出现第二份会过期的索引。
