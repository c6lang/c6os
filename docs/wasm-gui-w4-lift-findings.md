# W4 可行性尖峰：wl_demo.c → x64lang direct → 页面 adapter 跑得起来吗

> 状态：**尖峰结论 R1（2026-12-12，本机实测）**。回答的问题：`tests/linux/wl_demo.c`
> 能不能被 `x64lang --backend=direct --soft-mmu --lift-all` 提升成能在
> `web/x64-alpine/web/adapter.mjs` 里跑的 wasm，以及它到底要哪些 syscall。
> 配套：[wasm-page-gui-wayland.md](wasm-page-gui-wayland.md) §0.2/§7、
> [wasm-page-gui-contract.md](wasm-page-gui-contract.md) §2/§3.2。
> 工具：`build/x64lang` 0.4.0-m3（只读引用）、gcc 12.3.0（Deepin）、node 24.13。
> 交付：`web/x64-alpine/image/build-wl-demo.mjs`（可重复提升脚本）+
> `web/x64-alpine/tests/check-wl-demo-lift-node.mjs`（12 条断言，未注册进
> runner，见 §6）。

## 0. 一句话结论

**能提升，但有一个硬条件：编译不能照抄 G4 规则的 `-s`**——`gcc -static -Os -s`
的产物（无 `.symtab`）被 lifter **硬拒绝**（两种 lift 口径都拒）；去掉 `-s`
后同一份源码、同一个 gcc、同一套参数**干净提升**（`unsupported_insns=0`，两次
lift 字节一致），产物 9,189,717 B（gzip -6 后 0.85 MiB），并在 adapter 里跑到了
`socket(AF_UNIX)`——正好停在 W1 尚未落地的地方。

## 1. 拒绝原文与分类（为什么 `-s` 是致命的）

G4 规则（Makefile ~L1698）`gcc -static -Os -s -o $(X86)/wl_demo.elf` 的 ELF
（664,000 B，sha256 `7a70a0fba88b6e3e…`）在 **两种** 口径下都被拒，原文逐字：

```
x64lang: /tmp/w4spike/wl_demo.elf: wl_demo.elf: synthesized seed
sub_0000000000409380 at 0x0000000000409380 in .text: direct branch target
0x000000000040938f is not an instruction boundary; the module asserts no
extent for it: no .symtab row above it, no FDE covering it in its
PT_GNU_EH_FRAME index, so 8192 bytes of LF_SEED_CAP_BYTES is the only bound
```

分类：**不是指令问题，是函数边界发现问题**。

- 带符号重建后，`0x409380` 根本不是函数入口，是 `_int_malloc+0x170`（一条
  `je 0x409380`（位于 0x4093c0）的回跳目标）。musl 的分配器没编 unwind 表，
  所以那里也没有 FDE。
- `--lift-all` 的语义是"提升每个**符号表**函数"——stripped 产物没有符号表，
  lifter 只能从合成种子线性解码，解码漂移后遇到一个不是指令边界的分支目标，
  按契约硬错。
- **`--lift-all` 与否原文逐字相同**：所以收窄 lift 集合（只提升部分对象）救不了
  它；问题在发现，不在集合大小。
- objdump 在同一处显示 `je 0x40938f`，而 0x40938e 起是 5 字节的
  `f0 4c 0f b1 01`（lock cmpxchg）——线性扫的起点错一位就会读出这种"跳进指令
  中间"。漂移的确切机制留给 lifter owner 判定（§7 未确定事项 6）。

`docs/x64lang-stripped-lift.md` 的 stripped-entry 合成路线（`LF_SEED_CAP_*`）
就是为这种情况铺的路，本机这个 0.4.0-m3 已带合成能力（所以才走到"合成种子"
这一步才拒），但对这个二进制还不够。

## 2. 变体矩阵与产物数字

| # | 编译 | lift 参数 | 结果 |
|---|---|---|---|
| A | `gcc -static -Os -s`（G4 原样） | `--backend=direct --soft-mmu --lift-all --argv wl-demo` | **REFUSED**（§1 原文） |
| B | 同 A，去掉 `-s` | 同 A | OK：**9,189,639 B**，sha `4f6df712fc5d4096…` |
| C | 去 `-s` | 同 A 但**无 `--lift-all`**（仅可达集） | OK：8,034,243 B（reachable=710，funcs=715） |
| D | `-s` | 无 `--lift-all` | **REFUSED**（与 A 原文逐字相同） |
| E | 去 `-s`、`--lift-all` | `--argv wl-demo,--socket=/run/user/0/wayland-0,--width=64,--height=64`（脚本默认 argv） | OK：**9,189,717 B**，sha `ca3c97dc62f649ce…` |

- ELF：stripped `7a70a0fba88b6e3e6ea7726c0fda7e3a5986ba0be92f4cc2bc7d2e042632f479`
  （664,000 B）/ 带 symtab
  `bf80bce0c9c1488d2d185034b4caf7176cb4928ef6f8f7a570e344d62f96003f`（745,704 B）。
  symtab 只值 81 KB，而且**不进产物**——没有理由为 lifter 保它而付任何页面体积。
- `--argv` 是产物的一部分：B 与 E 只差 argv，差 **78 B**（与
  `build-uya-image.mjs` 头注释对 uya-agent 的量级一致）。
- **确定性**：同一 ELF 连续两次 lift 的 sha256 相同（`4f6df712…`、`ca3c97dc…`
  各自复现，跨进程、跨脚本/手工两种路径）——manifest 可以钉 hash。
- gzip：CLI `gzip -6` 887,486 B（E）；脚本内 `zlib.gzipSync(level 6)` 893,203 B。
  差异是 gzip 头字段，不是压缩差异。

`--stats` 原文尾巴（E，即脚本默认口径）：

```
x64lang: wrote /tmp/c6os-wl-demo-lift/stage-116770/wl-demo.wasm (9189717 bytes of wasm)
x64lang: stats backend=direct funcs=838 blocks=25116 instructions=84804 syscalls=107 bytes=9189717 structured=254 dispatcher=579 reachable=710 plan=922 direct_functions=833 direct_insns=84804 unsupported_insns=0
x64lang: stats coverage=95 opcodes
x64lang: stats soft_mmu=1 windows=7 mem_pages=477 mem_bytes=31260672
x64lang: stats data_bytes=372519 dropped_code_bytes=282816 data_segments=2509
x64lang: stats backend=direct modules=1 relocs=0 copies=0 plts=23
```

`unsupported_insns=0`、`modules=1 relocs=0`（静态单 ELF，无 DSO）、
`soft_mmu=1 windows=7 mem_bytes=31,260,672`——direct 后端对该程序**没有一条指令
拒译**；全部障碍都在边界发现（§1）和运行时语义（§4）。

## 3. adapter 实测（pre-W1 baseline）

做法按任务口径：把当时的 `web/x64-alpine/web/adapter.mjs` 及其兄弟模块**整目录
快照**到 `/tmp/w4spike/`（`adapter-snapshot.mjs`），只加一个**不改语义**的记录
wrapper（挂在 `guestImport.linux = { syscall: dispatch }` 那一行，记录
`(nr, args, ret)`），按 `check-mmu-capability-node.mjs` 的起法
`createRuntime({c6osWasm, guestWasm, tty, fs, argv, envp})` + `rt.run()`。
快照与仓库分离，W1/W2 并行改 `adapter.mjs` 不影响这组数字；记录本身不改变任何
返回值。

结果：**guest 启动成功并跑到 `socket(AF_UNIX, SOCK_STREAM)`，被答 `-ENOSYS(-38)`，
随后 `die()` 路径触发 reason 4 trap，exit 132**（§5）。dispatch 记录 13 条：

```
brk(0)=67108864 · brk(67112192) · set_tid_address(…)=1 · prlimit64(273)=0
rseq(334)=0 · prlimit64(302)=0 · readlinkat(/proc/self/exe)=12
getrandom(…,8)=8 · brk×3 · mprotect(16384,1)=0 · socket(1,1,0)=-38
```

与 native strace 的启动序列**逐条一致**，唯一缺席是 `arch_prctl(158)`——
direct 模块的 TLS 在 guest 内处理，不发这条（native/guest 的一个真实分歧，
见 §4 表）。

## 4. 实测 syscall 需求清单（最重要的产出）

**口径**：不是读 C 源码猜的。两个独立实测：

1. `strace -f -yy` 跑 **native** `wl_demo.elf` ↔ native `c6wl.elf`
   （`--socket=/tmp/w4spike/wayland-0 --width=64 --height=64`，c6wl
   `--output=frame.ppm --frames=3`）——**整条 run PASS**（wl_demo exit 0，
   c6wl 出 3 帧 PPM 12,301 B），52 条 strace；
2. §3 的 adapter 快照（同一启动序列，死在 socket）。

成功 run 的**完整**需求（x86-64 号），与契约 §3.2 的 W1 清单逐条对照：

| nr | 名字 | 次数 | §3.2 有？ | 现状（pre-W1 adapter） |
|---|---|---|---|---|
| 41 | socket(AF_UNIX,SOCK_STREAM) | 1 | ✅ 41 | `-ENOSYS`（走 kernelCall） |
| 42 | connect → `sun_path=…/wayland-0` | 1 | ✅ 42 | 未达（socket 先死） |
| **45** | **recvfrom**（事件泵，`recv()`） | **5** | ⚠️ **§3.2 写成 "45=recvmsg"** | `sysRecvfrom` **已经 pair-aware**（~L7085 `pairEndAt`→`pairRead`） |
| 46 | sendmsg（SCM_RIGHTS，恰 1 个 fd） | 1 | ✅ 46 | `-EOPNOTSUPP`（cmsg 拒绝） |
| 47 | recvmsg | **0** | ⚠️ §3.2 列了它当读侧 | 客户端从不调它 |
| 319 | memfd_create("wl-demo", 0) | 1 | ✅ 319 | **dispatch 无 case 319** |
| 77 | ftruncate(memfd, w*h*4) | 1 | ✅ 3.2 写的 76/285 **有误** | 无 case。**owner 复核**：`/usr/include/x86_64-linux-gnu/asm/unistd_64.h` → `__NR_truncate=76`、`__NR_ftruncate=77`；本仓库 `docs/c6os-linux-abi.md` L246–247 同口径（285 是 fchownat）。`ftruncate(fd,len)` 走 **77** |
| 9 | mmap(NULL, w*h*4, RW, **MAP_SHARED**, mfd, 0) | 1 | ✅ 9 | `directMmap` 是 bump allocator，**忽略 flags/fd** |
| 11 | munmap | **0** | ✅（诚实边界项） | wl_demo 从不 unmap |
| 24 | sched_yield | **0** | ✅ 24 | 只在 connect 重试环命中；首连成功即 0 次（印证设计 §2.6 的判断） |
| 1 | **write**（C→S 26 条消息里的 25 条） | **25** | ❌ **未列出** | `case 1`/pair write 今天已通 |
| 3 | close | 1 | ❌（§3.1 已涵盖） | pair close 已通 |
| 12/218/273/334/302/267/318/10 | brk×5, set_tid_address, set_robust_list, rseq, prlimit64, readlinkat, getrandom, mprotect | 各 1（brk 5） | ❌（均非 W1 范围） | **今天已答对**（dispatch case 齐全） |
| 158 | arch_prctl(ARCH_SET_FS) | native 1 / **guest 0** | — | direct 模块在 guest 内处理 TLS，不发这条 |
| 43/49/50/53 | accept/bind/listen/socketpair | **0** | — | 客户端一侧从不调（服务端才要） |

### §3.2 要补/改的三条（本尖峰的核心结论）

1. **把 "46/45 sendmsg/recvmsg" 更正为 "46 sendmsg / 45 recvfrom"**：x86-64 上
   45 是 recvfrom，47 才是 recvmsg；wl_demo 的事件泵（`pump()`、globals 读取）
   全部走 `recv()`→recvfrom(45)，**一次 recvmsg 都不发**。好消息：快照里的
   `sysRecvfrom` 已经 pair-aware，所以这条多半是"文档更正 + 测试断言"，不是新
   实现。若 W1 只按 §3.2 写了 47，测试会在第一帧就卡死。
2. **补 `write(1)` 进数据面清单**（或在 §3.1 的"既有 read/write 路径"处点名
   25/26）：C→S 的 26 条消息里只有 `create_pool` 那一条带 fd 走 sendmsg(46)，
   其余 25 条都是 write(2)。W1 的 sendmsg-only 心智模型会把 registry/bind/
   ack_configure/attach/damage/frame/commit 全部漏掉。
3. **319/77 的落地证据**：dispatch 目前确实没有 `case 319`、没有 ftruncate case，
   `case 9` 是忽略 flags/fd 的 bump——§3.2 的三项改法（adapter-owned memfd fd、
   `proc.shmMaps`、MAP_SHARED 判定）与实测需求一致，无遗漏项；`munmap(11)` 与
   `sched_yield(24)` 在这个客户端的成功路径上实测为 0 次，保留为诚实边界即可，
   不必为 wl_demo 提前实现。

其余启动类 syscall（brk/set_tid_address/rseq/…）adapter 今天已答对，W1 不用碰。

## 5. 一个意外的硬发现：musl printf 在 direct 后端上 trap（reason 4）

最小复现（与 wl_demo 无关的 20 行静态程序，同样 `-static -Os` 提升、同一 adapter
快照）：

| 程序 | 结果 |
|---|---|
| `write(2,"w\n",2)` | exit 3，输出 `w\n` ✅ |
| `dprintf(2,"plain\n")`（无 % ） | exit 3，输出 `plain\n` ✅ |
| `dprintf(2,"%d\n",5)` | **trap reason 4，exit 132** |
| `dprintf(2,"%s\n","x")` | **trap reason 4，exit 132** |
| `snprintf(b,8,"%d",7)`（不输出） | **trap reason 4，exit 132** |

reason 4 = "unknown control-flow target"（`docs/x64lang-wasm-backend-spec.md`
的冻结常量表）。两处 trap pc（`0x41c3e0`、`0x41cd70`）都落在
`__printf_buffer` 内、都是 `.rodata` 里 **绝对指针 8 字节表**
`step0_jumps.7`（0x4988c0）的 case 标签（`lea rsi,[rip+…]` →
`mov rax,[rsi+rax*8]` → `jmp *rax`）。`--survey` 报
`refused=0 … cfgs_indirect=59`——lifter 自认为没有拒绝任何东西，是
**computed-goto 表的种子/dispatch 没接上**，不是指令拒译。
`docs/x64lang-jump-tables.md` 修过 **relative-32** 表（`movslq`+`add`）；
这里是绝对指针表，属于残留缺口，要 lifter 侧再补一刀。

对 W 线的直接后果：

- **wl_demo 的 `die()` 会静默死**：`dprintf(2, "wl_demo: %s: %s\n", …)` 命中
  `%s` → reason 4 → exit 132，错误信息一个字都出不来。adapter baseline 里
  `socket=-ENOSYS` 之后就是这么死的。
- `pump()` 的 `WL_DEBUG` 调试输出（`dprintf(2,"EV oid=%u …")`）同样会 trap——
  **在 lifted guest 上开 WL_DEBUG 反而把程序打死**，W1/W2 调试时别用它。
- happy path 不碰 printf：wl_demo 成功路径只有 write/recvfrom/memfd/…，
  无格式化输出。所以它**不是 W1 的阻塞项**，但它让"guest 为什么死了"失去
  可观测性：任何 lifted GUI app 的失败都表现为 exit 132 + `stats().traps`
  里一条 `direct-trap`，而不是一条错误文本。测试断言要盯
  `stats().traps[].message`，别等 stderr。

## 6. 分发路线建议

**先 module store，后 PROGRAMS[]**（与 `wasm-page-gui-wayland.md` §7.2 的
"W4 决定"一致），理由带数字：

- **体积**：模块 gzip -6 后 **0.85 MiB**（887,486 B），而重打一次
  `image-uya.c6img.gz` 是 23.4 MB。W4 的 lift-调-试循环（改 argv/几何/服务端
  行为）每次都要换模块，module store（`.c6wasm` 运行时安装，
  `worker.js` ~L1276 / `_installedProgramFor`）不需要 rebuild image，迭代成本
  差 26 倍。
- **PROGRAMS[] 是终点不是起点**：`{ path:'/usr/bin/wl-demo', argv:['wl-demo'],
  libs:'auto' }` 一行加入即 canonical 化；静态 ELF 的 `libs` 闭包为空（§2
  `modules=1 relocs=0`），行本身零负担。等 E2E（W3 之后）稳定了再进。
- **argv 归属**：lift 时 `--argv` 烧进模块（78 B 差异可证）；shell `execve()`
  时被新 argv 覆盖。module store 安装时也应让 execve 的 argv 生效——
  **本尖峰没有验证** module store/execve 对烧入 argv 的覆盖行为（§7 未确定 2）。
- **fixture 门**：9,189,717 B > 4 MiB，**不进仓库**。`tests/fixtures/` 不放
  `.wasm`；重建命令一行（§8），全流程实测 ~4 s（两次 gcc + 两次 lift + 门检）。
  若 W4 要给 runner 一个不依赖 lifter 的快路径，可以只提交 manifest JSON
  （`build-wl-demo.mjs` 的产物）而不提交 wasm。
- **待注册**：`check-wl-demo-lift-node.mjs` 不进 `tools/ci/run-node-suites.mjs`
  （W1/W2 正在改该文件，锚点 A/B）。等两者落地后在 SUITES[] 追加
  `{ id: 'wl-demo-lift', file: 'check-wl-demo-lift-node.mjs' }`；该脚本在没有
  `x64lang`/`gcc` 的环境打印 skip 而非 FAIL。

## 7. 没能确定的事（诚实清单）

1. **printf trap 的根因**没定位到 lifter 代码行：`step0_jumps.7` 是绝对指针表，
   `--survey refused=0`，说明扫描/注册环节的判定条件没接住它；是绝对表扫描的
   ET_EXEC 门、`.rodata` home 判定还是 dispatch 表注册，需要 x64lang owner 看。
2. **module store / execve 对烧入 argv 的覆盖**未验证（需要能跑的 adapter+W1，
   且 `adapter.mjs` 正被 W1 改）。
3. **1280×800 的运行期成本**未测：本尖峰用 64×64 跑 trace；像素环写 3 帧
   1280×800（每帧 4 MB）在 wasm 里的耗时没量。
4. **`sched_yield(24)` 重试风暴**未在 adapter 里观测：baseline 死在 socket，
   连 connect 都没到，2000 次重试 × (connect+yield) 的形态只有 native 侧推断
   （首连成功为 0 次）。
5. **pair fd 上的 `poll(7)`/`POLLIN`**（契约 §3.1 的 fdQ 可读性）未测：
   wl_demo 用阻塞 recvfrom，不用 poll；这条只影响第二个 GUI app。
6. **stripped 拒绝里线性扫漂移的确切机制**：`je 0x40938f` 落在
   `f0 4c 0f b1 01` 中间，是真实的中指令分支还是种子起点错一位的表象，
   未深挖（需要 lifter 内部视角）。
7. `--soft-mmu` 对 `mmap MAP_SHARED` 的**真实语义差**（像素住在 guest window、
   服务端 `link.readMem` 读）只能等 W1 落地后验证；本尖峰只确认了
   `directMmap` 今天忽略 flags/fd。

## 8. 重建命令原文

```sh
# 1) 编译（关键：不要 -s；G4 的 -s 会被 lifter 拒绝，见 §1）
gcc -static -Os -o /tmp/wl_demo.elf tests/linux/wl_demo.c

# 2) 提升（参数口径照 build-uya-image.mjs 的 x64langDirectArgs）
x64lang /tmp/wl_demo.elf --backend=direct --soft-mmu --lift-all \
    --argv wl-demo,--socket=/run/user/0/wayland-0,--width=64,--height=64 \
    -o /tmp/wl-demo.wasm --stats

# 3) 一键（编译+提升+确定性校验+stripped 拒绝留证+4 MiB 门+JSON 清单）
node web/x64-alpine/image/build-wl-demo.mjs --stripped --json
#   默认产物 /tmp/c6os-wl-demo-lift/wl-demo.wasm（+ .json manifest）
#   --out 指到仓库内且 >4 MiB 时脚本以 EFIXTURE 拒绝落盘

# 4) native oracle（验证语义用的那条 strace）
gcc -static -Os -s -o /tmp/c6wl.elf user/c6wl/c6wl.c
/tmp/c6wl.elf --socket=/tmp/wayland-0 --output=/tmp/frame.ppm \
    --width=64 --height=64 --frames=3 &
strace -f -yy -o /tmp/demo.strace \
    /tmp/wl_demo.elf --socket=/tmp/wayland-0 --width=64 --height=64
```

## 9. 本尖峰改了什么

| 文件 | 性质 |
|---|---|
| `web/x64-alpine/image/build-wl-demo.mjs` | 新增：可重复提升脚本 + JSON manifest（含 stripped 拒绝留证、确定性校验、4 MiB 门、实测 syscall 需求表） |
| `web/x64-alpine/tests/check-wl-demo-lift-node.mjs` | 新增：12 条断言（未注册进 runner，§6） |
| `docs/wasm-gui-w4-lift-findings.md` | 新增：本文 |

**没碰**（按任务边界）：`adapter.mjs`、`wayland-server.mjs`、`page.js`、
`worker.js`、`tools/ci/run-node-suites.mjs`、`image/build-uya-image.mjs`、
`user/c6wl/*`、`tests/linux/wl_demo.c`（其 sha256 `03ea514b8bf6e7fe…` 未变）、
`tests/fixtures/`（产物 9.19 MB 超门，只留在 /tmp）。

## 10. 后续（wl-demo 已默认进固件）

§2 的 9,189,717 B / `ca3c97dc…` 是 `--width=64 --height=64` 的 argv 产物；
argv 是 artifact 的一部分，所以固件采用的 `--width=320 --height=200` 产物是
**9,189,719 B，sha256 `d748398b…`**（ELF `bf80bce0…`，745,704 B）。它经
`build-uya-image.mjs` 的新 `--program-elf` 装进 rootfs（`/usr/bin/wl-demo`，
0755、mtime=generatedAt，模块行 `kind:"program"`、闭包为空），容器随之
23,444,205 → 24,337,385 B gz（+893,180 B；下一个提交把 `wl-input-demo` 也
打进固件，又 +895,303 B → 25,232,688 B；第 10 行 `/usr/bin/git` 再加 +8,819,965 B → 34,052,653 B）。**页面默认路径不再需要
`?wlDemo=`**：容器自带该行，`?wlDemo=` 降为覆盖手段；无参数的真浏览器证据见
`web/x64-alpine/tests/check-firmware-wl-demo-chromium.mjs`（1600×1200、3 帧、
exit 0），pin 记录见 `tools/wasm-browser/build-x64-alpine.mjs` 的
`GZIP_ASSETS` 与 `web/x64-alpine/README.md` §"The single-file firmware"。
