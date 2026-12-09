# /tty 面板卡死：标签出来但 pane 内 shell 不响应

## 症状（用户报告，2026-12-09）

页面内 uya-agent TUI 输入 `/tty` 后标签条出现 `main [tty-1 ● ×]`，
但面板空白：无 BusyBox 横幅、无 `# ` 提示符，键入无回显，用户视角为卡死。

与上一缺陷（多次通讯后卡死，已修复并上线 `b062c602`/`a2249e4d`，
live adapter hash 已核一致）不是同一症状：那是运行中途累积触顶，
本症状是开 pane 当下子进程/泵送链路未跑通。此前 §6 门禁只断言
标签闪现（`已开 tty-1` + tab bar frame），从未验证 pane 内 shell
真正运行并回显（见 `check-tty-nested-node.mjs` 头注释与
`docs/c6os-uya-agent-multi-comm-hang-design.md` 未覆盖项）。

## 背景（代码事实）

`/tty` 语义（`check-tty-nested-node.mjs` 头）：agent 保留新 pty pair
的 master 端；fork 出的子进程打开 slave、setsid、TIOCSCTTY、
dup2 到 0/1/2、exec `$SHELL`；agent 从 master 读输出渲染标签页，
用户键入转发为 master write。两条 agent 运行路径在此分叉：

- 真模块路径（页面默认）：`runModule()` / `_moduleHostStep()`，
  agent 是 kernel module instance，无 guest proc 记录；
  fork 以 syscall 56/57/58 到达，`currentProc` 仍是 shell。
- 容器回退路径：已安装 program 子进程，有 proc 记录，
  fork 走 direct replay（`sysForkDirect`），子进程由
  wait4 的 `_stepChild` 或 pair 步进驱动。

pane 子进程由谁 step、shell 是否被停、master 是否对 agent 可读，
是三条链路的关键分叉点。

## 假设（按优先级，两名 worker 分别证实/证伪）

- H1 子进程未被调度：模块路由 fork 无人 step（无 proc 的
  `_pairStepChildren` 到不了）；或回退路由 agent 阻塞在
  master read/epoll 而从不 wait4，子进程永远没跑。
- H2 子进程被停住：pane shell 的 pgrp 非前台，setjobctl
  触发 SIGTTIN 自停循环；或 TIOCSCTTY/setsid 被拒后
  shell 阻塞在 /dev/tty 读写。
- H3 shell 已运行但输出困在 disc：adapter 的 poll/epoll
  就绪判定不认 pty master 可读，agent 永不被唤醒读 master，
  提示符实际已生成但不可见。
- H4 假死：提示符存在但行规程问题（canonical 未完成行、
  echo 关闭），键入无回显像卡死。
- H5 渲染归属错误：pane 内容应由 agent TUI 帧绘制到 console，
  但适配器/页面侧把 master 输出泵去了别处（或无人泵）。

## 复现任务（[sub-207]，基线 b062c602，只探不改）

- 先跑基线 `node web/x64-alpine/tests/check-tty-nested-node.mjs --case agent`
  确认其现行断言全过（只验"标签出现 + TUI 帧还在"）。
- 在其 harness 基础上加探针（允许 worktree 内未跟踪探针文件，
  禁止 git add）：`/tty` 命中后等 8s 抓帧，再键入
  `echo PANEALIVE207\r` 等 8s；记录标签条、pane 内容、
  是否出现提示符/回显；随后按原流程退出 TUI，
  收集最终 stats（processes 的 argv/state/pgrp、
  traps、fdCounts、ptyCalls 计数）与 adapter 日志中
  fork/exec/pty/setsid/ctty 相关行。
- 判读分层：子进程未生成 / 已生成但未运行 / 运行但被停 /
  已运行但 master 不可读 / 仅输入行规程问题。
- 页面默认真模块路由优先；回退路由能测则测，
  不能测写明边界。探针与日志路径写进汇报。

## 审计任务（[sub-208]，只读）

逐项追两条路由的 pane 生命周期（文件:行号证据）：
agent fork 的到达与处理（模块路由 currentProc 归属、
sysForkDirect 前置条件与拒绝点）、子进程 step 责任
（_stepChild 调用点、schedWait/pairWait 语义）、
exec 后 image 与 pid 保持、setsid/TIOCSCTTY 成功条件、
前台 pgrp 与 SIGTTIN/SIGTTOU 停止逻辑、master 的
poll/epoll 就绪与 read 路径（VFS ptyRead/disc）、
master write 到 slave 行规程的路径、pane 渲染归属
（agent ANSI 帧 vs 页面泵），以及 §6 门禁 ttyRaw 的来源。
输出按嫌疑排序：每项含证据行号、触发条件、与症状的
对应关系、最窄修复落点建议（不实施）。

## 验收

- 复现在任一生产路由上定位 wedge 层级（含子进程状态证据），
  或证明 Node harness 内不可复现并写明边界。
- 修复后：pane 内出现 ash 提示符且 `echo` 往返成功；
  `check-tty-nested-node.mjs` 的 agent case 增加 pane
  提示符 + echo 断言（不许靠放宽既有断言过关）。
- 全量相关门禁绿（tty-nested、pty-shell、single-file-boot、
  uya-agent-container）且 GitHub Tests 全绿后才推送；
  推送后核 live adapter hash 再向用户确认。