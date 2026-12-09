# uya-agent 多次通讯后卡死：复现 + 生命周期审计设计

## 症状（用户报告）

页面内与 `uya-agent` 多次通讯后卡死。单次运行（`--version`、首轮通讯）正常，
重复通讯/重复运行若干轮后无响应。前序已交付并验证：

- 裸名 `uya-agent` 经已安装程序子进程回退可运行（`09863fc7`，门禁
  `check-uya-agent-container-node.mjs` 三次运行 PRC 全 0）；
- `_activateProcess` 残留 `directWindows` 已清空（`73d39211`），其后管道
  毒化类失败消失；
- HEAD `82f577f2` GitHub Tests + Pages 全绿（run 48245910251 / 48245910217）。

本缺陷与上述无关：是"多次"才触发的累积/残留问题。

## 两条运行路径（嫌疑面不同，必须分别覆盖）

1. **真模块路径**（页面默认，worker 已暂存 `agentWasm`）：
   ash 内置 `uyaagentcmd` → `C6OS_NR_MODULE_RUN (0x434F5301)` →
   `adapter.runModule()`（adapter.mjs ~11178）：kernelPid→
   `c6os_module_load/start` → `c6os_run()` → `c6os_module_exit`，
   finally 还原 termios、清 `_moduleActive/_modulePendingArgv/Envp`。
2. **容器回退路径**（无暂存模块时）：`_runModuleInstalledFallback()`
   （~11066）：以子进程 `_runProcess(child)` 同步运行已安装
   `kind:"program"` 代理，finally 恢复父进程激活态、重算信号事实、
   `_retireProcessMemory(live)`、从 `parent.children` 与 `processes`
   移除子进程。注意该 finally **未显式**调用
   `_releaseProcessKernelFds/_releasePairFds`——是否由 `_runProcessInner`
   的退出路径负责，需审计确认。

通讯本身经网络桥（TCP/TLS 到模型端点）：BusyBox/agent 的 TLS 拷贝子进程
通过 socketpair 与主进程相连，对端 EOF/关闭依赖 pair 引用计数正确释放。
若每轮通讯泄漏 pair 引用、内核 slot、进程记录或窗口表，累积到某轮即 wedge。

## 假设（按优先级，审计逐项证实/证伪）

- H1 socketpair 引用泄漏：回退路径复制父 `pairFds` 并 `refs[end]+=1`
  （~11135），子进程退出时若不经 `_pairDropFd`，每轮 +N 残留 →
  对端永不 EOF → 某轮阻塞在读响应上。
- H2 内核 slot / pid 泄漏：子进程 `childSlot` 与 pid 在 trap 或
  exec-replace 路径未回收（`_runExec` 的 replacedBy），轮次累积后
  slot 耗尽或串话。
- H3 进程表残留：`processes` Map、`parent.children`、`_liveInstances`
  或 `fs.cwdByPid` 只增不减（内存上限门 `_liveInstances` 达 16 后
  fork 被拒表现为"卡死"前兆）。
- H4 termios/前台未还原：agent TUI 设 raw 模式后未恢复，shell 后续
  输入无回显/行编辑失效，看似卡死（真模块路径 finally 有还原，
  回退子进程路径依赖 guest 自身）。
- H5 网络端点状态：每轮新建连接未关（host socket 句柄泄漏）或
  epoll fd 残留于已退进程，轮次累积触发超时上限（PAIR_BLOCK_MS）。

## 复现任务（[sub-204]，只复现不改产品代码）

- 先读 `check-agent-net-node.mjs`、`smoke-shell-agent-node.mjs`、
  `tls-server-host.mjs`，复用其本地端点模拟方式（不得依赖外网）。
- 在页面级 harness（`boot-shell-thread.mjs` / 容器门禁同款 SabTty）
  中连续多轮通讯：单会话多轮往返优先；其次重复启动 agent ≥5 次。
  两条路径各测（真模块 agentWasm；容器回退无 agentWasm）。
- 每轮设界超时，记录：轮次、最后输出、shell 是否仍响应
  （`echo ALIVE`、^C）、`stats()` 中的 moduleRuns、kernelSlots、
  socketpairStats、fork/exec 计数。定位首个卡死轮次与卡死时的
  残留计数形态。探针放 /tmp，不进仓库。

## 审计任务（[sub-205]，只读不改）

逐项核对两条路径每轮的分配/释放配对（文件:行号证据）：
kernel slot、pid/`processes`、`_liveInstances`、pairFds 引用与
`socketpairStats`、pipeFds、`cwdByPid`、children、windows、
termios、模块记录（`moduleRecords`）、net socket/epoll。
覆盖正常退出、trap、exec 替换、异常四类收尾路径。
输出按"每轮递增且可达上限"的程度排序的嫌疑清单，
每项给出最窄修复落点建议（由后续实现任务执行）。

## 验收

- 复现：在任一路径上稳定复现 ≥N 轮后卡死（含 shell 不响应证据），
  或证明页面 harness 内不可复现并给出证据边界。
- 修复后回归门禁全绿：`check-uya-agent-container-node.mjs`、
  `check-single-file-boot-node.mjs`、`check-shell-netfs-node.mjs`、
  `check-agent-net-node.mjs`，并新增"多轮通讯"回归断言进既有门禁或新套件。
- GitHub Tests 全绿后才推送。

## 边界

- worker 只在自有 worktree 工作，禁止 git 操作；探针放 /tmp。
- 最窄修复：只动有证据的泄漏点，不顺手重构生命周期；
  不改测试期望来掩盖卡死（与既有"逐 guest 实证"规则一致）。
