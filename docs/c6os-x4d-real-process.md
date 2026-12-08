# X4d: real fork/execve/wait4 in c6os x86_64 Alpine

Status: implemented and verified, 2026-12-04. This is the current browser/Node
path under `web/x64-alpine/`; it supersedes the X4a fork-free BusyBox
workaround and the X4e fork-only POC.

## What is real

- BusyBox ash runs as a real x64lang-lifted x86_64 Alpine guest on the c6os
  canonical `linux.syscall` ABI.
- `clone(56)` with fork-like flags, `fork(57)` and `vfork(58)` create a new
  guest process with a distinct pid. `execve(59)` re-runs the same
  `busybox-sh-uya.wasm` image with a new argv, and `wait4(61)` returns the
  child status. `ls /` is no longer `APPLET_NOFORK`: it is a real
  fork + execve + wait4 child.
- The c6os per-process tables are **dynamic**, not a fixed 32 slots: each
  process has an fd descriptor row (shared fd objects with reference counts), a
  signal disposition/mask/pending row, and a pid->slot index, all grown on
  first use (2x doubling from `WASM_ARENA_BASE`, the end of the initial 2 MiB
  linear memory, extended with `memory.grow`), so the live process count is
  bounded by wasm linear memory instead of by a table size. The adapter also
  **recycles** kernel slots (sorted free list, slot 0 reserved for the pid-1
  shell): a session that forks 1000 processes still uses slots 0..2.
  `test-proc-tables.mjs` observes parent fdCount=3 / child fdCount=3 and parent
  signal mask `0x200` / child `0x0`;
  `web/x64-alpine/tests/check-proc-slot-node.mjs` pins the recycled slot
  numbers, the >32-slot concurrency path and the per-slot kernel footprint
  (200 sequential fork+exec, 64 co-resident children, 1000-iteration loop).
- The x64lang host bridge exports `__x64_host_fork`, `__x64_host_wait4` and
  `__x64_host_execve`. The adapter keeps one `WebAssembly.Instance` per
  process and snapshots the parent's linear memory on fork.
- The shipped BusyBox ash no longer uses `wasm-opt --asyncify`: the call
  stack is flat (`musttail call @__x64_call` + a per-task return stack), so a
  fork boundary is an ordinary unwind flag and preemption points come from
  the lifter. The runtime still exports the `asyncify_*` ABI names the adapter
  calls, so the JS side needed no change
  (`docs/x64lang-asyncify-retirement.md`). The process model itself is the
  c6os process table plus per-process wasm instances; the 44.8 MB agent
  module was never instrumented.
- `uya-agent` still starts the real 44,805,228 B `uya-agent-tui.wasm` module
  from the Alpine shell, renders its TUI through the c6os TTY, and Ctrl-C
  returns to the same shell.

## Evidence

| test | result |
|---|---|
| `tests/x4d/test-x4d.mjs` | `forkCount=1 execCount=1`, parent pid 1, child pid 2, child ppid 1, `wait4Status=0`, `PASS` |
| `tests/x4d/test-proc-tables.mjs` | fd parent/child `3/3`; signal mask parent `0x200`, child `0x0`; `syscallRc=0` |
| `web/x64-alpine/tests/smoke-shell-agent-node.mjs` | real `ls /`, real `uya-agent` TUI, Ctrl-C back to shell, `agentEncoding=gzip`, transfer `9,509,176 B`, `PASS` |
| `web/x64-alpine/tests/check-shell-agent.mjs` | Chromium: `[x4d] fork parent=1 child=2`, `[x4d] execve pid=2 argv=["ls","/"]`, `[x4d] wait4 ... status=0`, TUI, shell continues, `PASS` |
| `web/x64-alpine/tests/smoke-pipe2-node.mjs` | real builtin `echo hi \| cat` -> `hi`, no guest trap and no `EAGAIN`, shell prompt continues, `PASS` |
| `web/x64-alpine/tests/check-proc-slot-node.mjs` | 200 x `sh -c true` all rc 0 with the slot high-water mark flat at 2 (199 slot reuses); 64 co-resident children -> slots 0..65 with `fdCap`/`sigCap` 128 (the old build rejected slot 32); 1000-iteration fork+exec loop still slots 0..1; kernel tables at 1024 slots = 6,271 KiB arena / 8,320 KiB linear memory; `PASS` |

Artifacts:

| file | bytes | sha256 |
|---|---:|---|
| `web/x64-alpine/build/busybox-sh-uya.wasm` | 1,822,611 | `8dba04f6d59237ac1547260666736c0a0cc355d82511d6fd451ce30a89fcc253` |
| `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 556,732 | `a6f943da3b0f07bcf1138cd545b8957fc1510b230029d483758cd3dbc487bb53` |
| `web/x64-alpine/build/uya-agent-tui.wasm` | 44,805,228 | `e6af2920f11c28c6c0cd9cf057617f6227ed55e22aa0a1d23772d8d373332be5` |

## Honest boundaries

- `clone(56)` accepts only fork-like flags (`0` or `SIGCHLD`) with a null
  child stack; `CLONE_VM` and thread semantics are rejected with `-EINVAL`.
  `clone3(435)` accepts the same fork-like shape; `CLONE_VM`, a non-null child
  stack and thread-like flags are refused. `pipe(22)`/`pipe2(293)` are real
  16-slot in-kernel pipes (4 KiB each, nonblocking, EOF/EPIPE/EAGAIN, FIFO
  `fstat`, in-kernel `poll`); their real shell pipeline is covered by
  `web/x64-alpine/tests/smoke-pipe2-node.mjs`.
- `vfork(58)` is modeled as the same private-snapshot fork, not a shared
  address space.
- Each fork snapshots the full **34,340,864 B** wasm linear memory; the
  opt-in software-MMU COW core is not used by this non-soft-MMU shipped
  guest. This is memory-heavy but correct for the shell/agent path.
- `execve` re-runs the same `busybox-sh-uya.wasm` module with new argv. It
  does not load arbitrary x86_64 ELF binaries from the Alpine image; that
  would require a static-ELF loader in x64lang.
- There is still no hardware MMU or hardware page-fault isolation. The c6os
  process table is a software boundary; a buggy guest and the shared wasm
  runtime are not a hardware security boundary.
- ash's `exitshell()` `setjmp`/`longjmp` unwind remains a lift limitation;
  `exitcmd` uses the real libc `_exit(...)` / `exit_group` path instead.

## Reproduce

```sh
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist
node tests/x4d/test-proc-tables.mjs
node tests/x4d/test-x4d.mjs
node web/x64-alpine/tests/smoke-shell-agent-node.mjs
node web/x64-alpine/tests/check-shell-agent.mjs
```

The x64lang-side patch is `tools/x64lang/x4d-process.patch` (baseline:
`/tmp/x64lang-wasmopt5`); the BusyBox source-side patch is
`tools/wasm-linux/busybox-patches/x4d-ash-fork.patch`.

## Public deployment

- GitHub Pages workflow run `47230820307` completed successfully for merge
  commit `9ae3aa7` and force-pushed `gh-pages`.
- Public URL: `https://c6lang.github.io/c6os/` (HTTP 200, 3,453 B page).
- Public headless Chromium acceptance (same `check-shell-agent.mjs` flow with
  `C6OS_PUBLIC_URL=https://c6lang.github.io/c6os/`) returned `PASS` with
  `crossOriginIsolated=true`, `sabAvailable=true`, real `ls /`, `[x4d] fork` /
  `[x4d] execve` / `[x4d] wait4`, the real `uya-agent` TUI, Ctrl-C back to the
  shell, shell-after checks, exit 0, and no page console errors.
- Public asset checks: `busybox-sh-uya.wasm` 1,821,030 B sha `3855ea37...`,
  `c6os.wasm` 352,926 B sha `0af881ac...`, `uya-agent-tui.wasm` 44,805,228 B
  sha `e6af2920...`, gzip copy 9,509,176 B sha `12a73061...`.
- The public page uses the same X4d artifacts as the local Node/Chromium
  acceptance runs; no page-side shell or command API was added.

## 2026-12-04 更新：软 MMU、top/ifconfig、默认日志

- 两个 shipped 客户机都改为 **x64lang 软 MMU** 构建（lift `--soft-mmu`，
  wasm 链接 `-DX64_SOFT_MMU=1` + `wasm/x64_mmu.c`）：4 KiB 页表、内联 L1
  TLB、2 MiB block TLB、C 4-way TLB、真实 `mprotect`/fault 与 refcounted
  COW。BusyBox 客户机仍保留 X4d fork/execve/wait4 进程模型。
- 当前产物（替换本文上方的旧 X4d 数字）：
  | 文件 | bytes | sha256 |
  |---|---:|---|
  | `web/x64-alpine/build/busybox-sh-uya.wasm` | 11,345,262 | `fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1` |
  | `web/x64-alpine/build/uya-agent-tui.wasm.gz` | 15,769,072 | `413d1823fc3de6738f7a95992808e0e5c6a8fdb826c8765a4438997125e38762` (gz-only; raw 172,940,902 B exceeds GitHub 100 MiB) |
- 页面路径仍为“每进程一个 `WebAssembly.Instance` + fork 全内存快照”：软
  MMU 的页表/权限/COW 在进程内生效，但页帧不跨实例共享，因此不宣称页面
  fork 已使用跨进程 COW（x64lang 运行时的 COW 核心已在
  `docs/archive/x64lang-wasm-mmu-opt.md` 的 W2/W2c 中验证）。
- `top`/`ifconfig` 已可用：`top -b -n 1` 输出真实 Mem/CPU/PID 表，交互
  `top` 可 `q`/Ctrl-C 退出；`ifconfig`/`ifconfig lo` 输出
  `lo 127.0.0.1 Mask:255.0.0.0`。需要三个 guest 侧修复（PANDN 操作数顺序、
  x64 runtime 未知 ioctl 参数与 `ppoll`/`mkdir`/`utimensat` 转发、软 MMU
  栈窗口 4 KiB pad）以及页面适配器的 `SIOCGIF*`/真实 `TIOCGWINSZ`/
  `sysinfo(99)`/fork cwd 继承修复。验收：
  `node web/x64-alpine/tests/check-top-ifconfig-node.mjs`。
- 页面/Worker 主机日志默认关闭；`?debug=1`（或
  `window.__C6OS_PAGE.debug = true`）恢复，错误仍显示。见
  `docs/x64lang-soft-mmu-page.md`。

## 内存预算：重活必须串行（heavy-run）

页面套件不是「跑一下就完」的轻活：它们把整个 `/2` 容器解开、把 guest 和
uya-agent 都实例化成 wasm，峰值 RSS 以 GB 计。本机（64 GB / 44 核）实测：

| 跑法 | 峰值 RSS | 墙钟 |
|---|---:|---:|
| `check-single-file-boot-node.mjs`（单跑页面测试） | **966.7 MiB** | 2.2 s |
| guest 里跑 uya-agent 自测 ASYNC 轮（`run-guest.mjs`） | **8,347 MiB** | 12.3 s |
| 上面两个并行 | **≈ 17 GB** | — |
| `check-proc-slot-node.mjs`（默认：只跑内核表那腿） | **132.9 MiB** | 0.4 s |
| 同上 + `C6OS_HEAVY_TESTS=1`（1,264 个 guest 进程） | **1,941 MiB** | 37 s |
| `check-child-instance-cap-node.mjs`（上限自测） | **331 MiB**（子进程内） | 29 s |

最后一行就是事故现场：两个重活叠在一起，再挂一个别的测试，64 GB 机器直接
进 swap（当时 swap 用掉 9 GB，整机卡死）。所以规定：

**凡是会 boot guest / agent 的任务（上表那些，以及任何峰值 RSS 超过
~500 MiB 的新套件）都必须走 `tools/ci/heavy-run.mjs`，一次只跑一个。**

```sh
# 单跑：--max 是上限，-- 之后是要跑的命令（参数原样透传）
node tools/ci/heavy-run.mjs --max 12G -- \
    node web/x64-alpine/tests/check-single-file-boot-node.mjs

# 输出末尾固定三行，日志里永远能看到代价
# [heavy] peak RSS 966.6 MiB
# [heavy] wall 2.2 s
# [heavy] rc 0

# 已有活锁时，第二个实例立刻退出 75：不排队、不等待、不启动子进程
# [heavy] 另一个重活正在跑（pid=…，开始于 …），本次拒绝执行；锁：…
```

为什么是一个包装器，而不是三行 shell：

* **互斥**：`$TMPDIR/c6os-heavy.lock` 用 `O_EXCL`
  （`openSync`/`writeFileSync(..., { flag: 'wx' })`）原子创建，里面写 pid +
  开始时间。持有者还活着 ⇒ 第二个实例**立刻** `exit 75`
  （`EX_TEMPFAIL`）；持有者已经被杀（pid 查不到）⇒ 死锁被回收——一次
  `kill -9` 不会让这台机器永远跑不了重活。
* **内存上限**：优先
  `systemd-run --user --scope -p MemoryMax=<上限>`（子进程直接成为该
  scope 的 main pid，超限被内核 OOM 杀掉，rc=137）；没有 systemd-run
  （或 `HEAVY_RUN_FORCE_PLAIN=1`）时退化为普通 spawn，只串行 + 报峰值。
* **峰值**：读子进程 `/proc/<pid>/status` 的 `VmHWM`（内核记的高水位，
  轮询间隔 `SAMPLE_MS = 100`），结束时打 `peak RSS`。前提是 job 活过
  **一个采样窗口**：`wall` 短于 100 ms 时高水位读不到峰值，工具会多打
  一行 `[heavy] note: … peak RSS is a lower bound`，此时 `peak RSS` 只是
  下界、`--max-rss` 对它不成立；重活闸自测因此让子进程在分配的峰值上
  持有 `SAMPLE_MS × 12`，不让断言静默失效。同一个页面测试在本机重跑会
  在 943–1251 MiB 之间跳（V8 堆增长时机不同），**以 VmHWM 为准**；外部
  1 s 采样容易只看到 ~950 MiB，别用采样值做预算。

### 为什么不用 `ulimit -v`

实测过：`ulimit -v` 会把 wasm 误杀。V8 为 `WebAssembly.Memory` 预留了
巨量**虚拟**地址（与实际 RSS 无关），`-v` 一压就变成
`RangeError: WebAssembly.Instance(): Out of memory`，在真正吃到内存之前
就失败——`-v` 限的是地址空间，不是 RSS。要限 RSS 只有 cgroup
（`MemoryMax`）。用 `ulimit -v 12G` 跑上面那个页面测试会直接红，不是
「跑得慢一点」。

`tools/ci/check-heavy-run-node.mjs` 是这个闸自己的自测（并发第二个
rc=75 且不启动子进程、正常退出后锁清掉、非 0 退出码透传、`--max` 非法值
rc=2、`--max-rss` 超限 rc=99 且那行写明实测峰值与阈值、peak/wall/rc 三行
都在、死锁被回收、真实后端 systemd-run 那一腿）。

### 内存断言：`--max-rss <MB>`

`--max` 是 **cgroup 硬闸**（超了被内核杀，rc=137），`--max-rss` 是
**预算断言**（跑完读 `/proc/<pid>/status` 的 `VmHWM`，超了 rc=99）。两者
互补：前者防止把机器带走，后者防止重活悄悄膨胀。默认关闭——每个套件都带
一个阈值只会让闸变脆；预算明确的套件自己声明：

```sh
node tools/ci/heavy-run.mjs --max 12G --max-rss 1200 -- \
    node web/x64-alpine/tests/check-single-file-boot-node.mjs
# [heavy] rss cap 1200 MiB (--max-rss)
# [heavy] peak RSS 966.7 MiB
# [heavy] rc 0
# 超了则多一行，且 rc 变成 99：
# [heavy] rss over: peak 1300.2 MiB > --max-rss 1200 MiB (rc 99)
```

### 同时存活的 guest 实例上限（`C6OS_MAX_CHILD_INSTANCES`）

上面那个 8,347 MiB 的根子不是「编译大模块」，而是**一个活着的 guest
进程就是一个 `WebAssembly.Instance` 加一份完整线性内存**（shipped
busybox：约 11 MB wasm + 约 41 MB 内存），而 fork 在页面模型里真的是整份
内存拷贝。此前没有任何东西限制「同时活几个」，于是一个跑几百进程的套件
能吃光整机；`ulimit -v` 又不能用来限（见上）。

现在 adapter 数着活着的镜像：`_liveInstances`，**上限默认 16**
（`C6OS_MAX_CHILD_INSTANCES=<n>` 覆盖，`0` = 不限）。到上限后 fork 得到
**-EAGAIN**（`fork()` 返回 -1、errno EAGAIN，ash 打
`can't fork: Resource temporarily unavailable`），而不是继续吃内存；
`wait4` 收尸时 `_retireProcessMemory()` 立刻把 instance / 内存 / 快照
（含 replay 自己那份父镜像拷贝）一并放开并从集合里摘掉——这是让 GC 真能
把 RSS 还回去的关键（Map/数组留着引用，GC 收不回）。

上限数的是**同时**活着的实例，不是 fork 次数：`for i in …; do sh -c true;
done` 这种一次一个的循环永远碰不到上限（实测 1,000 次 fork 后活实例回到
0、RSS 只多 88 MiB），而被 co-resident 撑开进程树的才会被拒。页面上真会
用到的并发（一条管道 + 每个 pane 一两个 `cmd &`）离 16 还很远；真需要更多
的套件显式放宽（`check-proc-slot-node.mjs` 的 64 并发腿就是
`{ maxChildInstances: 0 }`，因为它测的是**内核行**而不是宿主镜像）。

自测：`node web/x64-alpine/tests/check-child-instance-cap-node.mjs`
（34 条断言：resolver、纯谓词、guest 内 N+8 次 fork 只成 N 个且拿到
EAGAIN、1,000 次顺序 fork 后无残留实例且 RSS 回落、环境变量真的生效）。

### 重活套件门控：`C6OS_HEAVY_TESTS=1`

**在 guest 里跑大套件**的腿（几百上千次 fork）统一 opt-in：

* 未设 `C6OS_HEAVY_TESTS=1`：每条腿打一行
  `skip (heavy: set C6OS_HEAVY_TESTS=1) <腿名>`，套件仍然 **exit 0**；
* 设了：腿照旧跑，仍然必须走 `heavy-run.mjs`（一次一个）。

页面默认路径（`check-single-file-boot-node.mjs` 那类 ~1 GB 的）不在门控
里——它是页面本身的验收，默认必须跑。门控的是「负载在 guest 里」的腿：
目前是 `check-proc-slot-node.mjs` 的 churn / concurrency / long-loop 三腿
（默认 0.4 s / 132.9 MiB，全开 37 s / 1,941 MiB）；helper 在
`web/x64-alpine/tests/heavy-gate.mjs`，新腿直接
`if (heavyGate('<腿名>')) await someLeg();`。
