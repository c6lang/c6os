# c6os-linux-abi：uya-agent 全 syscall 覆盖

状态：施工中（**本文件是计划，不是完成记录** —— 见下方 2026-12-07 校）。目标不是
把 c6os-linux-abi 扩成完整 Linux ABI，而是让
**uya-agent 实际会执行到的每一个 x86_64 syscall** 都从规范的
`linux.syscall(nr:i64, a1..a6:i64) -> i64` 入口得到真实语义，并经
x64lang/c6os 桥用真实 agent 验证通过。

> 2026-12-07 校：文中三处产物在仓库里都不存在 —— `/tmp/c6os-agent-syscall-matrix.tsv`
> （临时目录原文已不在）、`tools/c6os-linux-abi/agent-syscall-matrix.tsv`、
> `tests/c6os-agent-syscalls.sh`。已验收的覆盖记录是
> `docs/c6os-linux-abi-agent-coverage.md`。

## 范围

以原始静态 `uya-agent` 的可执行路径为准，枚举并覆盖：

- `--version`、`--help`、配置加载和静态 glibc 启动；
- `--probe`（本地 mock OpenAI server，纯 HTTP）和真实 HTTPS；
- 一次真实 one-shot `--chat`（本地 mock，避免外部凭据）；
- 能非交互跑完的 `--selftest` 子集（若其 fork/pipe 路径依赖完整体
  进程模型，则单列为后续里程碑，不得伪造成通过）。

只覆盖 agent 实际触达的号；未被 agent 使用的 c6os-linux-abi 规范号不因
本任务自动实现。所有未覆盖且未触达的号仍返回 `-ENOSYS`。

## 硬约束

1. 不伪造成功：`rt_sigaction`/`brk`/`mmap` 等不能返回 0 却什么都不做；
   要么真实实现，要么明确 `-ENOSYS` 并记录为 agent 不可达。
2. 号、参数顺序、64-bit 返回值和结构布局全部按 x86_64 Linux；不做
   wasm32 ILP32 转换。
3. 指针先校验 guest 线性内存范围，再跨内存拷贝；坏指针 `-EFAULT`，
   短 sockaddr `-EINVAL`。
4. `nr` 高 32 位非 0 -> `-EINVAL`；未收录号 -> `-ENOSYS`。
5. 不改变 legacy `wasm_syscall` 的号表/语义；规范入口只新增自己的语义。

## 分层

- **c6os-linux-abi 规范入口** `abi/wasm-linux/wasm_linux_abi.c6`：
  白名单、参数/结构校验、可复用的内核 VFS/socket/时间对象。
- **宿主桥** `tools/wasm-linux-abi/run-x64lang-guest.mjs`：
  guest 内存与内核 scratch 的跨内存拷贝；x64lang 运行时未内建的号。
- **x64lang 运行时** `wasm/x64_runtime.c`：
  已内建的 read/write/mmap/brk 等保持不变；新增 `linux.syscall` 导入模式，
  把其余 agent 号转发给规范入口，并声明每个指针参数。
- **测试**：
  - `check-linux-syscall.mjs` 合成用例；
  - 真实 `uya-agent --version/--help/--probe/--chat` 的 wasm 端到端；
  - 每个新增号至少一个独立命中/失败用例。

## M0 枚举结果（已完成）

原始 native agent 的 `--help`/`--version`/`--probe`/`--chat` 加 60 秒
`--selftest` 共观察到 97 个号；主路径并集 66 个，其中 40 个由 agent 进程
本身发出，26 个只来自它 fork 的 `bwrap`/`git` 子进程，31 个只在 selftest
出现。规范入口现状：14 FORWARDED、8 SPECIAL、9 REJECTED、66 MISSING。
矩阵原文在 `/tmp/c6os-agent-syscall-matrix.tsv`（97 行 + 表头）和
`/tmp/c6os-agent-syscall-matrix.md`（两者都不在仓库里，`/tmp` 下现在也不存在）；
独立核对命令见该报告 §8。

本轮实现边界（诚实口径）：

- **全部实现** agent 进程本身在主路径发出的 40 个号中的真实 ABI 部分；
  其中 `mmap/mprotect/munmap/brk/arch_prctl` 由 x64lang 运行时本地持有，
  `execve` 是宿主 loader 而不是 guest syscall，不能重复实现。
- **不把 26 个子进程-only 号算作完成**：`fork/execve/wait4` 之外的
  `bwrap` 命名空间/凭据号没有单 wasm 进程的诚实语义；如果 agent 的子进程
  探测失败，记录为“可选环境探测降级”，不伪造成功。
- **不把 31 个 selftest-only 号算作完成**：selftest 是诊断工具，且包含
  线程/信号/事件循环；本轮最多补其中能独立验证的启动/信号子集，其余在
  最终报告中单列为 process-model/TUI 后续。

## 分解

1. **M0 枚举矩阵**：strace 原始 native agent 的各路径，交叉检查 `.ll`
   中 `__x64_syscall` 站点，列出 (号, 名称, 路径, 当前规范入口状态,
   所需语义)；写入 `tools/c6os-linux-abi/agent-syscall-matrix.tsv`（**该文件不在树里**；
   `tools/c6os-linux-abi/` 现在只有 `check-probe.mjs`、`check-tables.mjs`、
   `known-gaps.tsv`、`linux-x64-table.mjs`、`probe.c`）。
2. **M1 启动/文件面**：`open`、`readlinkat`、`getcwd`、`fstat`、`poll`、
   `fcntl`、`dup*`、`gettimeofday` 等；启动不再依赖静默失败。
3. **M2 网络面**：`socket(41)`/`connect(42)`/`sendto(44)`/`recvfrom(45)`/
   `setsockopt(54)`/`getsockopt(55)` 都是真实宿主通道（TCP + 解析器用的
   UDP/53）；`sendmsg(46)`/`recvmsg(47)` 由 x64lang 运行时经软 MMU 编组后
   重新进入 44/45，不单独占 ABI 号；`socketpair(53)` 由 adapter 自己持有
   两端对象与阻塞等待，不经过本 ABI 表。
4. **M3 内存/进程面**：`brk`/`mmap`/`mprotect`/`munmap`、`arch_prctl`、
   `set_tid_address`、`set_robust_list`、`rseq`、`prlimit64`/`setrlimit`；
   明确哪些由 x64 运行时本地处理、哪些必须走规范桥。
5. **M4 信号/终端面**：`rt_sigaction`/`rt_sigprocmask`/`timer*` 等 TUI
   所需语义；不做假成功。
6. **M5 验收**：真实 agent 的所有非交互路径通过；矩阵每一行有命中证据；
   x64lang 自测和 c6os 既有 gate 不回归。

## 进度（本轮）

- M1/M2 已合入 `c7e6001`：`open(2)`、`readlinkat(267)`、`setsockopt(54)`
  有真实宿主通道和负例测试；`check-linux-syscall` checks=106、TCP echo、
  `check-probe`、`check-tables`、`make check-wasm-linux-abi` 全过。
- x64lang 侧 opt-in `--linux-abi` 变体已实现并验证：
  canonical hello 1 import / 27 B / exit 60；真实 agent
  `--version` 16 B、`--help` 12,611 B（sha256
  `6d75be58…ef7f`）经规范入口逐字节一致；默认 hello 仍 10 imports、
  sha256 `79e39487…fcd3d`。变体运行在 `/home/winger/x64lang`，尚未提交。
- M4 已合入 `80248b9`：`rt_sigaction`/`rt_sigprocmask`/`kill` 等真实单进程
  处置表、阻塞掩码和 pending 位；`check-signals` checks=64。明确不做异步
  投递，`rt_sigreturn(15)`/`sigaltstack(131)` 仍 `-ENOSYS`。
- M3 已合入 `4e7e289`：`stat(4)`/`newfstatat(262)`/`access(21)`/
  `faccessat2(439)`/`mkdir(83)`/`getdents64(217)`，以及 `prlimit64`/
  `setrlimit`/`set_tid_address`/`set_robust_list`/`rseq` 的启动/进程状态
  子集；真实树 canonical checks=194、信号 checks=64。
- 网络已合入 x64lang `3f09ae9`：真实 one-shot `--probe` 经规范入口、
  `C6_WASM_NET=1` 和本地 mock 返回 HTTP 200，trace 命中
  `socket=1/connect=1/setsockopt=2`；对应 canonical artifact
  `/tmp/uya-agent-canonical-probe.wasm`（35,496,820 B，
  sha256 `8378d5a6…c9bb7`，1 import `linux.syscall`）。
- M5 真实 agent 收敛：`--version` 16 B、`--help` 12,611 B（sha256
  `6d75be58…ef7f`）、`--probe` HTTP 200、`--chat "reply OK only"` exit 0
  且 stdout 128 B 含 `pong`；chat 的真实根因是 x64lang
  `X64_MAX_MAPS=64` 不足，不是 env（env 通道 Q/S 已停止，不作为依赖）。
  x64lang 已提交 `0e7770b`（64→1024），当前 M3/K 内核复验通过。
- 仍缺：服务端 socket 子集、文件变更类（unlink/rename/symlink/chmod/
  chdir/umask/pread64/statfs/statx）正在隔离副本实现；selftest-only 号、
  进程模型（fork/exec/wait/pipe2）单列，不能靠返回成功冒充。
- **2026-12-07 校准（旧文曾把 53/46/47 列为未实现，已过时）**：
  `socketpair(53)` 归 adapter 所有（两端对象、阻塞等待、poll 都在
  `web/x64-alpine/web/adapter.mjs`），不经过本 ABI 表；`sendmsg(46)`/
  `recvmsg(47)` 由 x64lang 运行时折叠进 44/45，真实 agent 的解析器读
  走的就是这条路径。页面成品 agent 的完整链路已由
  `web/x64-alpine/tests/check-agent-net-node.mjs` 固定：`open
  /etc/resolv.conf` -> UDP/53 DNS -> `socket(41)`/`connect(42)`/
  `sendto(44)`/`recvfrom(45)` -> TCP `connect(42)` -> 客机内 TLS（TOFU
  固定叶子）-> `setsockopt(54)` -> `POST /v1/responses` HTTP 200。启动配置
  侧（无 scheme 的 `--base-url`/`UYA_AGENT_BASE_URL` 归一化、agent 自带
  默认端点、显式 `UYA_AGENT_OFFLINE=1`、无端点提示）由
  `web/x64-alpine/tests/check-agent-argv.mjs` 固定。

## 验收命令

```sh
# 研发门（每个新增号）
node tools/c6os-linux-abi/check-tables.mjs
node tools/c6os-linux-abi/check-probe.mjs
make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak
node tools/wasm-linux-abi/check-linux-syscall.mjs

# 真实 agent 端到端（本地 mock）
sh tests/c6os-agent-syscalls.sh          # **该脚本不在树里**，这条验收命令现在跑不了
```

最终必须出现 `PASS: c6os-linux-abi agent syscalls`，并保留每个路径的
stdout/stderr、HTTP 状态和 syscall 命中计数；不能用“进程退出 0 但没走
该 syscall”充当覆盖。

## 风险

- `fork/execve/wait4/pipe2` 若 selftest 必跑，会需要完整的进程模型，可能
  超出本轮；以“真实 agent 主路径全覆盖 + 明确不可达清单”为诚实边界。
- `mmap/brk` 的 guest 内存不能由 c6os 内核堆代替；必须由 x64lang 运行时
  或宿主桥持有，不能假装内核 `brk` 成功。
- 真实 HTTPS 会话头问题（`MissingSessionID`）不是 ABI 缺口，验收用本地
  mock；真实 TLS 只作附加证据。
- x64lang 的 `linux.syscall` 导入还没有正式构建开关；需要先做最小 POC，
  避免把默认 10-import 产物改成 11-import 而破坏既有 gate。