# c6os 多端 arch 适配层（browser / node / x64 / esp32s3）

> 状态：施工设计（2026-12-08）· 契约 v1
> 目标：**四个端都真正启动同一份 `kernel/*.c6` 内核**，并把 c6os-linux-abi
> 在每端的真实可用性用证据写实，而不是用口号写实。

---

## 1. 目标（验收口径）

四个 arch 模块，名字就是命令：

| 模块 | 文件 | 端 |
|---|---|---|
| `c6os-arch-browser` | `web/x64-alpine/web/c6os-arch-browser.mjs` | GitHub Pages 页面（headless Chromium） |
| `c6os-arch-node` | `tools/c6os-arch/c6os-arch-node.mjs` | Node 宿主（无浏览器） |
| `c6os-arch-x64` | `tools/c6os-arch/c6os-arch-x64.mjs` | x86-64 裸机（qemu-system-x86_64） |
| `c6os-arch-esp32s3` | `tools/c6os-arch/c6os-arch-esp32s3.mjs` | ESP32-S3 真板（USB-Serial/JTAG） |

每个模块导出的 `run()` **必须真的把 c6os 跑起来**并交回证据（串口/终端/
qemu 串口里由 c6os 自己打印的字节），不是只做静态检查：

- browser：页面 Worker 加载 `web/x64-alpine/c6os/build/wasm-load/c6os.wasm`，
  跑 Alpine BusyBox 客机（`linux.syscall`），读回 xterm 文本。
- node：`adapter.mjs` 实例化同一个 `c6os.wasm` + 同一个客机 wasm，跑真实命令。
- x64：`make x86-*`（本机实测 `x86-sched` 可构建、qemu 打印 `c6os x86 sched test`
  / `PASS: x86 sched`；`x86-user` 修 `ptrace.o` 后可链接）→ qemu 串口证据。
- esp32s3：`make s3` → `build/s3/c6os.bin` → `tools/flash-s3.sh` 烧写 →
  读 `/dev/ttyACM0` 的 `c6os s3 boot` / `c6os: alive`。

“最大程度复用内核”是**可度量的**：每端描述符列出它真正编译的
`kernel/*.c6` 清单，`tools/c6os-arch/index.mjs` 计算并集/交集/覆盖率，
`cli run --all` 打印这张表。两个 wasm 端共用同一份内核产物
（`c6os.wasm`，sha256 相同），x64 与 S3 各自从源码编同一批内核文件。

---

## 2. 本机事实基线（施工前实测，2026-12-08）

| 端 | 实测 | 备注 |
|---|---|---|
| browser | `build-x64-alpine.mjs` 可把页面 stage 到 `build/arch-dist`（44 文件/48 MB） | Chromium 139 + qemu 8.2 都可用 |
| node | `node tests/x4d/test-x4d.mjs` PASS（fork/execve/wait4 + Alpine shell） | 基线绿，可作回归 |
| x64 | `make x86-sched` + qemu：`c6os x86 sched test` / `PASS: x86 sched` | `make x86`（hello IR 规则）与 `make x86-user` 当前红 |
| esp32s3 | `esptool chip-id` 可连真板（303a:1001，v0.2，8MB PSRAM） | `make s3` 当前红，`make s3-min` 绿 |
| 工具链 | `c6c 0.6.7`（实际为 superc 0.7.0 线：`--llvm-no-prefix`/`-nostdlib` 成为显式开关） | 这是下列两处基线红的原因 |

基线红项（施工前置修复，见 §7）：

1. `make x86-user`：`sys.o`/`sig.o` 引用 `lx_ptrace`，`user` 目标的对象表漏了
   `ptrace.o`（`linux/ptrace.c` 已存在）。修：对象表补一项。
2. `make s3`：`port/s3/wifi_glue.c` 里约 20 个诊断变量（`s_pr_prev_type`、
   `s3_zfmt`、`s_ack_n` …）声明在 `#ifdef S3_WITH_WIFI`（行 8594）内，
   使用点在该 guard 之外 → xtensa-gcc 报 undeclared。修：把这些声明移出
   guard（或给使用点补 guard），`S3_WITH_WIFI` 打开时仍只有一份定义。
3. `make x86`（hello）走 `--emit-llvm` 老路径，当前 c6c 默认加 `c6_` 前缀且
   自带运行库；这一端改用 `x86-sched`/`x86-user` 的 `--emit-ctu` 路径，
   **不改**老 IR 规则（不在本目标范围）。

---

## 3. 契约 v1

### 3.1 公共常量（`contract.mjs`，浏览器安全：不得 import `node:*`）

```js
export const ARCH_CONTRACT_VERSION = 1;
export const ARCH_IDS = [
  'c6os-arch-browser', 'c6os-arch-node', 'c6os-arch-x64', 'c6os-arch-esp32s3',
];
export const ARCH_KINDS = { /* id -> 'wasm-host' | 'native' */ };
export const RUNTIMES = {
  'c6os-arch-browser': 'wasm32-unknown-unknown',
  'c6os-arch-node': 'wasm32-unknown-unknown',
  'c6os-arch-x64': 'x86_64-elf',
  'c6os-arch-esp32s3': 'xtensa-esp32s3',
};
export class ArchError extends Error { constructor(code, message) { … this.code } }
export function conform(arch) -> { ok, id, problems: [{code, message}] }
export function assertArch(arch)   // throws ArchError('EBADARCH')
```

`conform` 校验：`id ∈ ARCH_IDS`、`contract === 1`、`kind` 与 id 匹配、
`describe()` 返回合法描述符、`run`/`plan` 是函数、`wasm-host` 端还必须有
`createTty`/`createFs`/`createNet`（或说明为何不提供）。

### 3.2 描述符（`describe(options)`，纯函数，不落盘、不启动进程）

```js
{
  id, contract: 1,
  kind: 'wasm-host' | 'native',
  runtime,                       // 见 RUNTIMES
  entry,                         // 该端的启动入口（文件/符号/CLI）
  portLayer: [ 'web/x64-alpine/web/adapter.mjs', … ],   // 仓库相对路径，必须存在
  kernelSources: [ 'kernel/tick.c6', … ],               // 该端真正编译的内核源文件
  linuxAbi: {
    supported: true | false,
    entry: 'linux.syscall' | 'int 0x80' | 'syscall' | null,
    guest: 'x86_64-linux-elf' | 'alpine-busybox' | null,
    reason: '' | '…',            // supported=false 时必须写清阻断点
  },
  capabilities: { tty, fs, net, cache, clock, process, build },  // 全为 boolean
  requires: { tools: ['node','qemu-system-x86_64',…], artifacts: [ … ] },
}
```

### 3.3 计划与运行

```js
export function plan(options) -> {
  arch, steps: [{ name, cmd, args, cwd, writes: [] }],
  artifacts: [{ path, minBytes, optional }],
  blockers: [{ code, reason }],      // 例如缺 chromium/qemu/串口/当前树红
}
export async function run(options) -> evidence   // 真的启动 c6os
```

`run()` 的公共选项：`{ root?, quiet?, timeoutMs?, saveLog? }`；
每端另有自己的选项（见各端模块头注释）。`quiet` 只影响日志，不影响证据。

### 3.4 证据（evidence）

```js
{
  arch, contract: 1,
  ran: true,                    // c6os 真的执行过
  ok: true,                     // 声明的事都做到了（boot + 该端的断言）
  kernel: {
    source: 'wasm' | 'native' | 'firmware',
    artifact: 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm',
    sha256: '…', bytes: 556732,
    sources: [ 'kernel/tick.c6', … ],       // 实际编译清单
  },
  linuxAbi: { supported, used, entry, guest: { artifact, sha256, kind }, marker },
  boot: { markers: ['c6os s3 boot'], output: '…（截断到 8 KiB）', ms: 1234 },
  checks: [{ name, ok, detail }],
  exitCode: 0,
  reason: undefined,            // ran=false 时必须给可操作的 reason
  commands: [{ cmd, args, exitCode }],
}
```

硬规则：

- `ran:true` 必须伴随 `boot.markers` 里至少一条**由 c6os 自己打印**的字节
  （内核 banner、`PASS: …`、`[c6os]` 行）；页面侧不得用静态文案冒充。
- `ok:false`/`ran:false` 时必须给 `reason`（缺工具、缺设备、基线红、超时），
  **不得**伪造成功。
- `linuxAbi.supported:false` 时 `linuxAbi.reason` 写清阻断点；`run()` 仍可
  `ok:true`（该端的内核启动是成功的），是否算通过由调用方用
  `--require-linux-abi` 决定。

### 3.5 注册表与 CLI

`tools/c6os-arch/index.mjs`：

```js
export async function loadArch(id)     // 动态 import 四个模块
export function kernelSources(root)    // 递归 kernel/**/*.c6
export function kernelDigest(root)     // sha256(排序后的 "路径\0文件sha256")
export function reuseReport(descs)     // { union, sharedByAll, perEnd, coverage }
```

`tools/c6os-arch/cli.mjs`（`node tools/c6os-arch/cli.mjs …`）：

```
list
describe <id...>|--all
plan <id...>|--all
run <id...>|--all [--quiet] [--require-linux-abi] [--json] [-- <端选项>]
```

`run --all` 打印四端证据摘要 + 内核复用表；任一端 `ran:false` 退出 1；
`--require-linux-abi` 时 `linuxAbi.supported:false` 也退出 1。

---

## 4. 四端矩阵

| | browser | node | x64 | esp32s3 |
|---|---|---|---|---|
| 内核产物 | 提交的 `c6os.wasm` | 同一份 `c6os.wasm`（sha256 相同） | `make x86-*` 现场构建 | `make s3` 现场构建 |
| 内核源 | wasm 内核清单 | 同上 | `X86S_C6` + `kernel/*.c6` | `S3_C` + `kernel/*.c6` |
| 客机 | Alpine BusyBox（x64lang 提升） | 同一客机 wasm | Alpine rootfs（`check-alpine`） | 无 MMU/用户态，见下 |
| linux ABI | `linux.syscall`（x86_64 号/结构） | 同左 | `int 0x80` + 用户态 | **不支持**（硬 gate） |
| 证据 | xterm 文本 + `__C6OS.status()` | 客机 stdout + `rt.stats()` | qemu 串口 | 真板串口 |

### 4.1 browser（`c6os-arch-browser`）

- 入口：`web/x64-alpine/web/worker.js`（页面 Worker）。模块提供
  `createBrowserArch({ sab, log, relayUrl, dohEndpoints, workerUrl })` 返回
  `{ createTty, createNet, createFs, describe }`，Worker 用它构造 `SabTty` /
  `createNetBridge` / `MountedFs(ImageFs)`，行为与现在逐字节一致。
- `run()`：stage 页面（`build-x64-alpine.mjs --root build/arch-dist`，已在仓库内）
  → `startPagesServer` → headless Chromium（CDP）→ 等 `__C6OS.termText()` 出现
  客机提示符/命令输出 → 证据 `linuxAbi.marker`（例如 guest `echo` 的回显 +
  `C6_WRITE` 计数增长）。
- 缺 chromium：`ran:false, reason:'ECHROMIUM: …'`。

### 4.2 node（`c6os-arch-node`）

- 入口模块即 CLI。`createNodeArch({ imageDir, input, echo, log })` 提供
  `createTty`（`MemoryTty`，从 `tests/x4d/node-host.mjs` 移入，单一来源）、
  `createFs`（`loadImage` → `ImageFs`，可选 `MountedFs`）、`createNet`（Node
  无 Worker，返回 `null` 并在描述符里写实）。
- `run({ guest, argv, envp, input })`：`adapter.createRuntime` + `rt.run()`，
  默认 `argv=["busybox","sh","-c","echo c6os-arch-node; ls /; exit"]`。
- 证据要求：`boot.markers` 含客机命令输出；`checks` 含
  `linux.syscall` 面被走到（`rt.stats()` 的 syscall/fork 计数或 stdout）。
- `tests/x4d/node-host.mjs` 改成从本模块 re-export，x4d 回归必须保持绿。

### 4.3 x64（`c6os-arch-x64`）

- `plan()` 给出 `make <target>` 命令与产物（`build/x86/<name>-disk.img`）。
- `run({ mode })`：
  - `mode:'alpine'`（**默认验收模式**）：`make x86-alpine` → qemu（`-cdrom`）→
    断言 `alpine-M12-alive` / `m12ok` / `alpine-cd-ok` / `alpine-M12-done`。
    这是 x64 端唯一**同时**满足“真跑 c6os-linux-abi（真实 Alpine 用户态走
    `int 0x80`）”与“最大内核复用（25 个 `kernel/*.c6`：基础内核核 6 +
    VFS/NET 条件集）”的模式，所以作为默认；冷缓存首次构建会联网取 Alpine
    minirootfs（`ALPINE_ROOT`/`ALPINE_EXTRA_PKGS`，见 Makefile）。
    实测：ISO 13,348,864 B，构建 + 启动合计 ~24 s（缓存热）。
  - `mode:'sched'`（快）：`make x86-sched` → qemu → 断言
    `c6os x86 sched test` + `PASS: x86 sched`（只证内核启动，`linuxAbi.used:false`）。
  - `mode:'user'`：`make x86-user` → qemu → 断言 ring3 / `hello from ring3`
    （c6os-linux-abi 在裸机上的最小入口证据；该 L1 镜像只链 personality，
    `kernel.sources` 为空，写实不掩饰）。
- `describe().kernelSources` = alpine 模式的源清单（25），与默认 run 一致；
  `kernelSourcesByMode` 保留 sched 6 / user 0。
- `linuxAbi.supported:true`，`entry:'int 0x80'`。
- 缺 qemu：`ran:false, reason:'EQEMU: …'`。

### 4.4 esp32s3（`c6os-arch-esp32s3`）

- `plan()`：`make s3` → `tools/chkimg.py` → 直接 `esptool … --before default_reset
  --after hard-reset write-flash 0x0`（工具自己把板子切进下载模式；下载失败才回退
  `tools/flash-s3.sh`）→ 读串口。
- `run({ flash = false, port = '/dev/ttyACM0' })`：
  - `flash:false`：只构建 + 校验镜像，`ran:false, reason:'needs --flash（真板烧写是显式动作）'`；
  - `flash:true`：烧写 → `tools/serial.py` 读串口 → 等
    `c6os s3 boot` / `c6os: alive`（默认镜像）或
    `hello from s3 user` / `c6os s3 linux-abi: PASS`（linux-abi 镜像）→ 证据。
    `boot.output` 永远回填读到的字节（截断），无 marker 时 reason 带
    `ENOBOOT: …` 与 panic 首行摘要。
- 缺板：`ran:false, reason:'ENODEV: /dev/ttyACM0 …'`。
- **真板实测（2026-12-08）**：镜像烧到 0x0 后启动成功，串口出现
  `c6os s3 boot`（4 次）与 `c6os: alive`（5 次），模块 `run({flash:true})`
  给出 `ran:true, ok:true`、8/8 checks。烧写前已用 esptool 整片备份 16 MB
  flash 到 `build/backup/flash-16MB.bin`。
- **启动修复（已验收）**：镜像原先带一个 `Load addr 0x00000000` 的 PADDING
  段（elf2image 为填 DROM(0x20) 与 IROM(0x10000) 之间的 64 KiB 对齐空洞而
  插入），ROM 会去“加载”它并往地址 0 写 → `StoreProhibited` 复位循环。
  `port/s3/link.ld` 现在把 DROM 用零填到 IROM 的 LMA，镜像里不再有该段。
- **linux ABI：FLAT 门禁 + ABI 入口，M1 已在真板通过（写实）。**
  `include/c6os/caps.h` 区分
  `C6OS_CAP_LINUX_ABI_FULL = MMU|USER|IRQ_USER`（x86-64，7）与
  `C6OS_CAP_LINUX_ABI_FLAT = USER|IRQ_USER`（S3/Xtensa，6）；`LINUX_ABI=1` 时
  `CAPS_S3=6`，Makefile 门禁允许并加 `-DC6OS_LINUX_ABI_FLAT=1`。
  c6os-linux-abi 的号/结构是 **x86_64** ABI（`docs/c6os-linux-abi.md`），
  客机必须重编译到 Xtensa，且 FLAT 是单地址空间、无隔离（不是安全边界）。
  `port/s3/linux_abi.c` 提供 FLAT 端口面与 ABI 入口
  `s3_linux_syscall(nr,a1..a6)`（填 `LxRegs` → `lx_syscall()` → i64 返回），
  `tests/t_s3_linuxabi.c6` 在内核上下文里打入口自测。真板实测
  （干净构建 + 烧写，hash 已验证）：

  ```
  c6os s3 boot / c6os s3 linux-abi bringup
  hello from s3 kernel ABI / write ret=25
  [lx] ENOSYS nr=9999 / unknown ret=-38
  c6os s3 linux-abi: PASS
  ```

  因此描述符是 `linuxAbi:{supported:true, entry:'s3_linux_syscall',
  guest:null, mode:'flat'}`；`guest:null` 是写实的——**还没有用户态客机**
  （Xtensa `syscall` 陷阱帧 + `PS.UM` 属 M2），范围 C（用户 2026-12-08 决定）
  只做 ABI 入口，不承诺跑完整 Linux 用户态。设计、四个根因（IROM 只有第 1 页
  被 ROM 映射、call0 调 windowed libgcc、进程表没内存、`write` 的 -EFAULT）与
  M2 清单见 `docs/c6os-s3-linux-abi.md` §7.1~§7.3。

---

## 5. 内核复用度量

- 每端 `describe().kernelSources` 是**它真正编译的文件**：
  browser/node 用 wasm 内核清单（`kernel/tick.c6` + `port/wasm/*` +
  `abi/wasm-linux/*`，共 6），x64 默认 alpine 模式（基础内核核 6 + VFS/NET
  条件集，共 25；`sched` 只 6、`user` 为 0），S3 是 `S3_C`（9）。
- `reuseReport` 给：并集、四端交集、每端条数、覆盖率百分比。
- **2026-12-08 实测**（`reuseReport` 对四个 describe 的输出）：

  | 端 | kernelSources |
  |---|---|
  | browser | 6 |
  | node | 6 |
  | x64（alpine） | 25 |
  | esp32s3 | 9 |
  | **并集** | **33** |
  | **四端交集** | **`kernel/tick.c6`（1）** |
  | 覆盖率 | 3% |

  怎么读这张表：四端编的是**同一棵 `kernel/` 树**，没有一份 fork 的内核；
  wasm 两端是同一份 `c6os.wasm`（sha256 相同），它们编的是 wasm personality
  （`kernel/tick.c6` + `port/wasm` + `abi/wasm-linux`）；x64 与 S3 编的是
  LiteOS-M 语义的内核核，各自按端口需要取子集（x64 alpine 最全，25）。
  交集小是**端口裁剪的如实结果**，不是复用失败：覆盖率 = 交集/并集，
  只回答“多少文件被四端同时编进去”。
- 两个 wasm 端必须给出**同一 sha256** 的 `c6os.wasm`；若不同，`ok:false`。
- 不做“用当前源码重建 wasm 内核”的承诺：页面内核是提交产物，本机 c6c
  版本线不同（§2），重建不在本目标内；证据里同时给出源清单与产物 sha256，
  让读者自己判断。

---

## 6. 文件与所有权（并行施工，互不重叠）

| 施工单元 | 文件 |
|---|---|
| 前置修复 | `Makefile`（`user` 对象表 + `c6os-arch-*` 目标 + node suite 注册）、`port/s3/wifi_glue.c`（诊断声明移出 guard）、`tools/ci/run-node-suites.mjs`（新增套件） |
| 契约/注册表/CLI | `web/x64-alpine/web/c6os-arch-contract.mjs`、`tools/c6os-arch/index.mjs`、`tools/c6os-arch/cli.mjs`、`tools/c6os-arch/contract.test.mjs` |
| browser | `web/x64-alpine/web/c6os-arch-browser.mjs`、`web/x64-alpine/web/worker.js`、`tools/wasm-browser/build-x64-alpine.mjs`（stage 清单 + 版本源）、`tools/c6os-arch/browser.test.mjs` |
| node | `tools/c6os-arch/c6os-arch-node.mjs`、`tests/x4d/node-host.mjs`、`tools/c6os-arch/node.test.mjs` |
| x64 | `tools/c6os-arch/c6os-arch-x64.mjs`、`tools/c6os-arch/x64.test.mjs` |
| esp32s3 | `tools/c6os-arch/c6os-arch-esp32s3.mjs`、`tools/c6os-arch/esp32s3.test.mjs` |

文档：本文件；README 的文档表补一行。

---

## 7. 施工顺序与验收命令

1. 前置修复（必须先行，否则 x64/S3 端无产物）：
   - `make x86-user` 链接通过；`make check-linuxabi` PASS（ring3）。
   - `make s3` 产出 `build/s3/c6os.bin`，`python3 tools/chkimg.py …` OK；
     `make s3-min` 不回归。
   - `node tests/x4d/test-x4d.mjs` 保持 PASS。
2. 契约 + 注册表 + CLI：`node --test tools/c6os-arch/contract.test.mjs`。
3. 四端模块各自单测（不需要硬件的部分用假件；真跑放验收）。
4. 跨端验收：
   - `node tools/c6os-arch/cli.mjs run --all`（默认不烧板）：
     browser/node 真跑；x64 默认 `mode:'alpine'` 真跑（linux ABI + 25 个内核源）；
     S3 构建 + 校验，`ran:false` 写清 `needs --flash`。
     **退出码**：`--all` 要求四端都 `ran:true && ok:true`，所以不烧板时它退出 1
     （S3 那端没跑，属设计行为）。要一次全绿用
     `node tools/c6os-arch/cli.mjs run --all -- --flash`（会自行把板子切进下载
     模式烧写默认镜像，再读串口等 `c6os s3 boot` / `c6os: alive`）。
   - 快速回归：`node tools/c6os-arch/cli.mjs run c6os-arch-x64 -- --mode=sched`
     → `PASS: x86 sched`。
   - 烧板验收：`node tools/c6os-arch/cli.mjs run c6os-arch-esp32s3 -- --flash`
     → 自行把板子切进下载模式烧写，再读串口等 `c6os s3 boot` / `c6os: alive`。
   - `node tools/c6os-arch/cli.mjs run c6os-arch-x64 -- --mode=user`
     → `hello from ring3`。
   - `--require-linux-abi`：四端现在都报 `linuxAbi.supported:true`
     （S3 是 `entry:'s3_linux_syscall'`、`mode:'flat'`、`guest:null`），所以
     ABI 门本身全绿；但退出码仍受 `ran/ok` 门约束，不烧板时依旧是 1。
5. 回归：`make check-node-suites` 中的新套件；`tests/x4d/*` 全绿。