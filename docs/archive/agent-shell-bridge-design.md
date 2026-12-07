> **已归档（2026-12-07）**：本文件描述的是wasm 时代 uya-agent `run_shell` 宿主桥（R9）设计，现行文档是 [docs/x64lang-page-pty.md](../x64lang-page-pty.md)。

# uya-agent run_shell 的 wasm 宿主桥（R9）

> 状态：设计 · 相关：[wasm-linux-alpine-v4-design.md](../wasm-linux-alpine-v4-design.md)、
> [wasm-backend-design.md](../wasm-backend-design.md)

## 1. 问题

`uya-agent.wasm` 的工具表里有 `run_shell`（见生成的
`build/wasm-probe/uya-full/agent.wasm.c`）。它的实现 `sh_run_foreground()`
使用 `pipe2` + `fork` + 子进程 `execve("/bin/bash","-c",cmd)`，父进程
`waitpid`/读管道。c6os 的 wasm 用户态本来就没有：

- 真实 fork COW（单 wasm 实例、单线性内存）；
- native `execve` 语义（只能加载 wasm 镜像，且需要进程模型）；
- `pipe2` 的完整内核实现。

因此纯聊天 `hi` 能跑，但 `run_shell` 只会走到 `fork()==-1` 或
`execve()==-ENOSYS`，工具结果不会真正产生命令输出。R9 的目标不是伪造
fork，而是给这条工具路径一个**显式 opt-in** 的宿主执行桥。

## 2. 设计

### 2.1 生成 C 的后处理注入

不在 `/home/winger/uya` 或编译器源码里改；只在
`tools/wasm-probe/uya-full/preprocess.py` 对生成 C 做后处理：

1. 注入一个弱导入声明，例如
   `extern int32_t uya_host_shell(const char *cmd, const char *cwd, uint8_t *out, int32_t out_cap, uint8_t *err, int32_t err_cap);`
2. 用 `replace_fn()` 把 `sh_run_foreground` 替换为一个包装：
   - 先调用 `uya_host_shell(...)`；
   - 返回值 `>= 0` 表示宿主桥已处理，写入 `out_s`/`err_s` 后返回退出码；
   - 返回 `-ENOSYS`（或未启用）时走原来的 `pipe2/fork` 代码路径。
3. 桥默认关闭：`run-agent.mjs` 的 `uya_host_shell` 导入在
   `UYA_WASM_SHELL_BRIDGE=1` 之前一律返回 `-ENOSYS`，确保默认行为不变。

### 2.2 两个执行档位

| 档位 | 命令在哪执行 | 用途 | 是否 V4 |
|---|---|---|---|
| R9a host-bridge | 宿主 `bash -lc`，显式 allow 列表 | 先证明 agent 工具循环能执行命令并回填结果 | 否 |
| R9b guest-bridge | 一个 wasm-linux root 的 guest `/bin/sh -c`，可调用 guest git/make/c6 | 逼近最终验收 | 否（仍是 V1-V3 桥） |

必须先完成 R9a；R9b 复用 `tools/wasm-linux/linux-host.mjs` 和 R8 的
guest root/tool 安装逻辑，不把 host shell 冒充 guest。

### 2.3 安全与边界

- 只有显式 `UYA_WASM_SHELL_BRIDGE=1` 才启用；默认 `run_shell` 仍失败。
- 命令 allow/deny 由宿主实现决定；不得把 API key、session、token 写入
  agent 的 stdout/日志或仓库。
- 输出缓冲区有上限，超限截断并标记，不能越界写 agent 线性内存。
- 这不是 V4：没有真 fork COW、没有 dlopen/ptrace；报告必须写
  `host-bridge` 或 `guest-bridge`，不能说“纯 wasm shell”。
- 不改 Uya 编译器；`run.sh` 重新生成 `agent.gen.c` 后，
  `preprocess.py` 的注入仍然可重复。

## 3. 验收

1. 新脚本用本地 mock LLM：第一轮返回 `run_shell` tool_call
   `{"command":"echo AGENT-SHELL-OK"}`，第二轮返回 final；断言 agent
   真的收到 `AGENT-SHELL-OK` 并结束。不能依赖真实模型随机行为。
2. `UYA_WASM_SHELL_BRIDGE` 未设置时，同一 tool_call 返回失败，命令不执行。
3. `node tools/wasm-probe/uya-full/run.sh` 可重建 agent.wasm；imports
   只多出 `uya_host_shell`，纯 `hi` 路径不回归。
4. 末行必须是 `PASS: wasm uya-agent run_shell via host bridge` 或
   `PASS: wasm uya-agent run_shell via guest bridge`，失败用
   `BLOCKED at stage ...`，不得用 PARTIAL 冒充 PASS。

## 4. R9a 原型状态（2026-11-30）

已实现一个**不进入默认 artifact**的 guest-exec 原型：

- `tools/wasm-probe/uya-full/guest-exec-patch.py` 只替换
  `sh_run_foreground()` 函数体，保留签名和调用点，改为
  `env.uya_guest_exec(cmd, cwd, out, outcap, err, errcap)`；
- `tools/wasm-probe/uya-full/build-guest-exec.sh` 生成
  `build/wasm-probe/uya-full/agent-guest-exec.wasm`（17045496 B，
  imports 含 `env.uya_guest_exec`，导出 `memory`/`__main_argc_argv`）；
- `tools/wasm-host/guest-exec-run.mjs` 在独立的 node 进程中用
  wasm-linux guest `/bin/sh -c` 执行命令；
- `tools/wasm-host/run-agent.mjs` 提供 `uya_guest_exec`，只有显式设置
  `UYA_GUEST_EXEC_ROOT` 时才执行，否则返回 `-ENOSYS`。

真实 LLM 冒烟证据（`/tmp/guest-exec-live.log`）：
agent 的 `bash` 工具调用走到 `[guest-exec] rc=0 out=15B`，界面输出
`✓ Bash ... exit 0`，最终回答包含 `exact stdout: agent-guest-ok`。
这证明工具执行链已通；但首轮的 `run-agent.mjs` 仍因最终回复提取过严而
打印 `FAIL: no non-empty real LLM reply`。该检测已修复（提交 `3eb993e`），
并用真实 LLM 重跑通过：

- 命令：`UYA_GUEST_EXEC_ROOT=/tmp/uya-guest-exec-root node
  tools/wasm-host/run-agent.mjs build/wasm-load/c6os.wasm
  build/wasm-probe/uya-full/agent-guest-exec.wasm -- --proxy "$UYA_AGENT_PROXY"
  "Use the bash tool to run exactly: echo agent-guest-ok. Then report the exact stdout."`
- 结果：`[guest-exec] rc=0 out=15B`，最终 `reply snippet` 含
  `Exact stdout: agent-guest-ok`，`RUN_RC=0`，末尾
  `PASS: wasm uya-agent hi`。日志保存在 `/tmp/r9a-final-live.log`。

确定性 mock-LLM 测试尚未落地；上述真实 API 重跑是可重复的验收证据，
但需要运行时注入 key。R9a 的下一步 R9b 是让 agent 在 guest 内驱动
`git clone` + `make check-wasm-core`（host 只桥接 git，编译仍在 guest）。

边界：这是 **host/guest bridge（V1-V3 档）**，不是真 fork/exec，也不是
V4；默认 agent artifact 不含该补丁。

## 5. R9b：agent 驱动的 clone+make（已通过，host git 桥）

`tools/wasm-v4/check-agent-vps.mjs` 不再由宿主脚本代跑命令，而是：

1. 在临时目录里铺好 guest root：guest `/bin/sh`、`make.wasm`、c6/ll-link/
   merge/validate、busybox 工具；
2. 启动 patched `agent-guest-exec.wasm`，给真实 uya-agent 一个两步提示；
3. 只接受 agent 自己发出的两次 `bash` 工具调用：
   - `git clone file://<repo> /work/c6os` → `native-git-clone`（V1 host git 桥）；
   - `make check-wasm-core`，cwd=`/work/c6os` → `guest-make`
     （guest make/c6/ll-link/merge/validate，`hostExec: disabled`）；
4. 校验 `.git`、`PASS: wasm-validate: c6os`、以及
   `build/wasm-core/c6os.wasm`（127639 B，magic `0061736d`）。

已验证两次真实 LLM 会话：

- `/tmp/check-agent-vps2.log`：`native-git-clone rc=0`、`guest-make rc=0`、
  validator PASS、artifact 127639 B；末行
  `PASS: agent-driven V1-V3 clone+build inside wasm-linux`；
- `/tmp/r9b-self-check.log`：同一 harness 自跑，49 秒，exit 0，PASS，artifact
  127639 B；guest clone 的 HEAD 为 `51232d6`。

边界与已知问题：

- 这是 **V1-V3（host git 桥）**：`git clone` 由宿主 git 执行，clone 结果写进
  导出的 guest root；编译和校验全部在 guest wasm 内完成，没有 host spawn make。
- 不是 V4：没有真 fork/exec，也没有纯 guest 的 TCP/DNS/git。
- 真实 LLM 有随机性：一次验证跑里模型把 `git clone` 放进了 guest sh，
  `guest-sh rc=126`、`guest-make rc=2`，harness 正确判 FAIL；目前依赖提示
  词和两次成功样本，尚未加确定性 mock/自动重试。
- harness 的断言不依赖 `run-agent.mjs` 的最终回复启发式；因此日志里可能出现
  `runner rc=1`，但 `check-agent-vps.mjs` 仍可用命令路由日志和 artifact 判定
  PASS。最终回复检测的通用修复仍待单独处理。

## 6. 最终验收：agent 驱动 HTTPS clone + guest 编译 + 验证

已用真实 `uya-agent.wasm` 完成一次与最终验收同形的会话：

```sh
source ~/opencode-suppurt.conf
export WASM_GUEST_KEEP=1
node tools/wasm-v4/check-agent-vps.mjs --https
```

结果（`/tmp/r9b-https-agent.log`，exit 0）：

- agent 第一轮 `bash`：`git clone https://github.com/c6lang/c6os.git /work/c6os`
  → `native-git-clone rc=0`，clone 的 remote 就是 GitHub，HEAD
  `4da68bb82a122e354459ab61cdf1ab84330e0175`；
- agent 第二轮 `bash`：cwd `/work/c6os`，`make check-wasm-core`
  → `guest-make rc=0`，guest make/c6/ll-link/merge/validate 全部在
  guest wasm 内运行（`hostExec: disabled`）；
- `PASS: wasm-validate: c6os`，产物
  `/work/c6os/build/wasm-core/c6os.wasm` 为 127639 B、magic `0061736d`；
- 末行 `PASS: agent-driven V1-V3 clone+build inside wasm-linux`。

这满足最终验收的 **V1-V3 档**，并明确各环节的宿主桥位置：

| 环节 | 在哪里执行 | 宿主桥 |
|---|---|---|
| HTTPS clone / DNS / TLS | 宿主 `git`（经显式 `https_proxy`） | 允许（V1） |
| clone 落盘 | 导出的 guest root（可写、宿主目录持久化） | 只写 guest root |
| make/c6/LLVM link/merge/validate | guest wasm-linux 内 | 禁止（`hostExec: disabled`） |
| 最终 `wasm-validate` | guest wasm-linux 内 | 禁止 |

边界（必须随验收一起声明）：静态链接；**没有**真 fork COW、`dlopen`、
`ptrace`、guest TCP/DNS/TLS；不是 V4，V4 要求 clone 与 build 都在纯 guest
wasm 内完成。确定性 mock/自动重试属于后续硬化项，不影响本次真实会话的
PASS 证据。

## 7. 风险

- 生成 C 的单 TU 结构很大，替换 `sh_run_foreground` 的签名/结构体字段
  必须与 `Buf` 布局一致；先用最小编译验证。
- `run_shell` 的输出有 `cap`（`cfg->max_tool_out`）与超时参数，宿主桥必须
  实现超时/截断，不能无限等待。
- agent 的 TUI/headless 请求路径可能对工具结果格式敏感；mock LLM 测试要
  覆盖 tool_call → tool result → final 的完整一轮。
- 真实模型的安全/权限语义不能由宿主桥代替；它只是执行层。
