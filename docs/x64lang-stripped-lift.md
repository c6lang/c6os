# stripped 静态 ELF 的整体 lift（设计 / 任务）

状态：2026-12-06 的任务记录，这条线已经走过去了。stripped 静态入口的 lift 与工具
接线（`c5c64b4`、`49cc3b6`）之后，`tools/x64-docker-guest.mjs` 对 stripped 静态镜像
走 direct 直出（见 `docs/x64lang-docker-guest.md`）；动态镜像那半的**当前边界**在
`docs/x64lang-dynamic-linking.md`（2026-12-07 实测：boot 阻塞已清零，剩三条功能缺口
见该文 §5.4）。本文保留的是当时的设计与任务拆分，不是现状。

## 1. 现状与目标

> 2026-12-07 校：下面这段"今天直接报 `x64lang needs function symbols to find
> code`"是打 `stripped-entry.patch` 之前的状态；现在这条镜像走 direct 直出
> （`docs/x64lang-docker-guest.md` §5）。

今天 `tools/x64-docker-guest.mjs` 对 `busybox:1.36.1-uclibc`（static、无
`.symtab`/`.dynsym`）直接报：

```
x64lang needs function symbols to find code
```

但 lift 侧的闭集发现并不需要符号本身，只需要「入口地址 + 有界函数体」。x64lang
的 `stripped-entry.patch`（已记录在 `tools/x64lang/patches/`）在**完全没有符号表**
时从代码合成入口：`e_entry`、`DT_INIT/DT_FINI`、init/fini 数组、IFUNC resolver、
无符号的直接 call 目标、无符号数据表里的函数指针；函数体用线性解码到第一个支配
全部已见分支目标的终止指令，并受 `LF_SEED_CAP_BYTES`/`LF_SEED_CAP_INSNS`/
`LF_SYNTH_NEAR_MAX` 约束。有 `.symtab` 的镜像走原路径，逐字节不变。

实测（本机，/tmp/x64lang-strip2 的已打补丁二进制）：合成的 stripped busybox
guest 在 x4d adapter 里跑 `busybox echo hello` 输出 `hello`。所以缺的是**接线与
证据**，不是新的合成算法。

## 2. 交付分解

1. **x64lang（/tmp 树，不入仓）**
   - 在 `/tmp/x64lang-final/x64lang` 上 `patch -p1 < tools/x64lang/patches/stripped-entry.patch`，
     `C6C=... ./build.sh` 重建。
   - 基线 vs 打补丁各跑一次 `./tests/run.sh`，ok/fail 集合必须一致（新增
     callseed/callseed_cap legs 计入 ok）；保存两次输出。
   - 用**用户镜像里的真实 ELF**（`/tmp/bbroot/rootfs/bin/busybox`，
     1 145 088 B，static、完全 stripped）跑 `--lift-all --soft-mmu`，记录 stats。
   - **解码缺口（第二补丁 `lift-opcode-gaps.patch`）**：真实镜像比合成测试件多出
     一整套编码 —— `0f c3` MOVNTI（uclibc `memset`）、`f5` CMC、`66 0f 71/72/73`
     SSE2 立即数移位组（`pslld`/`psraw` 等真实出现的成员），以及两族**语义上**
     进不了模型的 FP 形式：未建模的 x87（浮点 printf/dtoa 的 `d9 05` 等）和
     `0f 5d`/`0f 5f` 的打包 `minps`/`maxps`。前三族按精确语义实现（MOVNTI 是普通
     store、CMC 只反转 CF、移位组计数 ≥ lane 宽度时整组移出）；两族 FP 形式不改
     模型（该子集刻意不做舍入与 NaN 规则），改为扩展既有 `--lift-all` skip 分类：
     整个函数记为 `; skipped ... x87 FP (unmodelled)` / `SSE FP arithmetic
     (unmodelled)`，报告拒绝编码的地址，入口不跳过，调用到它时仍是 reason-4
     trap。这样非浮点 applet（echo/--list/sh/…）可 lift 可运行，浮点 applet 拿到
     可定位的 trap，而不是整镜像被一条指令卡死。
2. **工具接线**（`tools/x64-docker-guest.mjs`）
   - `validateExecutable`：完全 stripped（无 `.symtab` 且无 `.dynsym`）不再拒绝；
     仍拒绝「有符号表但没有 FUNC」和 dynamic（除非 `--allow-dynamic`）。
   - `fix-start-sym.py` 对无符号表 ELF 退出 3：这条路径跳过 fixer，把原 ELF
     复制到稳定 lift 路径（保持内容寻址缓存语义）。
   - `readElfInfo`/summary 暴露 `stripped`；lift 失败时若镜像是 stripped，给出
     「当前 x64lang 早于 stripped-entry.patch」的提示。
   - 头注释 / `--help` 的「static 且未 strip」陈述同步。
3. **固件去重**（`tools/x64-docker-image.mjs`、`web/x64-alpine/web/image-firmware.mjs`、
   `web/x64-alpine/web/vfs.mjs`）
   - 背景：官方 busybox 镜像的 applet 是**硬链接**（`nlink = 405` 个名字指向同一个
     inode；排序后第一个路径是 `/bin/[`，不是 `/bin/busybox`）。`packRootfs` 逐文件读，
     2 MB rootfs 会打成 282 MB 固件。
   - 契约：`packRootfs` 按 `(st_dev, st_ino)`（`st_nlink > 1`）去重；**排序后第一次
     出现的路径**拥有 payload，后续条目仍是 `kind: "file"`，加可选字段
     `hardlink: "/owner"`，`offset: 0,
     bytes: 0, size: <目标大小>`，不写进 blob。格式号仍是
     `c6os-x64-alpine-image/1`（可选字段，旧固件照旧解析）。
   - `image-firmware.mjs` 校验该字段（绝对路径、非空、不得与 offset/bytes 冲突，
     不要求目标在文件顺序上靠前）。
   - `vfs.mjs` 的 `ImageFs` 在全部节点装载后做第二遍解析，把 `data` 指向目标
     `data`（stat 的 size 由 `data.length` 得出，自动正确）。
   - 测试：`tools/x64-docker-image.test.mjs` 增加硬链接 rootfs 打包断言
     （固件大小、blob 只含一份、`/bin/echo` 数据等于 `/bin/busybox`）。
4. **验收测试**（`tools/x64-docker-guest.test.mjs`）
   - 第 5 个 case 从「stripped 被拒绝」改为「stripped 能构建并启动」：
     `busybox:1.36.1-uclibc` → wasm 写出、import `linux.syscall`、
     `exe.elf.stripped === true`、固件里 `/bin/echo` 的 `hardlink` 指向 **排序后第一个
     带 payload 的 `/bin/*` 路径**（本镜像为 `/bin/[`）且字节数 > 1 MB、≥ 100 条
     `/bin/*` 0 字节 hardlink 行、`ImageFs` 读 `/bin/busybox` 与 `/bin/echo` 字节
     相等、固件 < 16 MiB、guest 跑 `busybox echo hello` 输出 hello、
     `busybox --list` 含 sh/echo/top。
   - 「有符号表但 0 个 FUNC」的负例仍由 validate 单测/文档覆盖（镜像罕见）。
5. **文档**
   - `docs/x64lang-docker-guest.md`：用法、管线第 3 步、失败表、已知缺口、固件去重
     （owner 是排序后第一个路径，官方镜像为 `/bin/[`）。
   - `tools/x64lang/README.md`：`stripped-entry.patch` 与 `lift-opcode-gaps.patch`
     的应用 / 重建 / 门禁命令、合成规则、x87 skip 语义。
   - `docs/todo.md` 若已有对应条目则勾掉。

## 3. 验收命令

```sh
# 主门（静态未 strip + stripped + dynamic 拒绝 + 固件 + 真启动）
X64LANG_BIN=/tmp/x64lang-final/x64lang/build/x64lang \
  node tools/x64-docker-guest.test.mjs

# 打包器（含硬链接去重）
node tools/x64-docker-image.test.mjs

# 用户原始命令
node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc \
  --out /tmp/guest.wasm --gzip --firmware /tmp/guest.c6img.gz --json

# x64lang 自身：基线 == 打补丁的 ok/fail 集合
(cd /tmp/x64lang-final/x64lang && ./tests/run.sh)
```

## 4. 已取得的证据

- 工具 + 固件：`c5c64b4`（硬链接去重）、`49cc3b6`（stripped 接线）；两文件固件实测
  440 entries / blob 1,227,520 B / 容器 767,203 B，owner `/bin/[` 1,145,088 B，
  `/bin/echo`、`/bin/sh` 经 `ImageFs` 读出与 `/bin/busybox` 逐字节相同。
- stripped 合成件的端到端（本机）：lift 12.0 s，link 31.2 s（缓存热），wasm
  18,682,765 B，boot `{"rc":0,"trap":null,"out":"hello\n"}`，`--list` 48 个 applet。
- `stripped-entry.patch` 的 x64lang 门禁：570 ok/21 FAIL → 573 ok/7 FAIL，新增失败 0；
  未 strip fixtures 的 `.ll` 逐字节不变。
- 真实镜像 `busybox:1.36.1-uclibc`：只带 `stripped-entry.patch` 时停在 MOVNTI，之后
  依次是 FCOMI/CMC/SSE2 移位组；`lift-opcode-gaps.patch` 落地后**整体 lift 成功**：
  exit 0，`functions=3808 instructions=318738 syscalls=219 traps=6 dispatcher=56174
  skipped=10`，IR 435,428,134 B；10 个跳过函数是 4 个未建模 x87 浮点
  （uclibc dtoa/printf 家族，0x4d2cbf…0x4d8be1）、4 个 SSE FP 算术（`0f 5d`/`0f 5f`
  的 `minps`/`maxps`，0x41f37a…0x44d34b）和 2 个既有 CPU-feature 类
  （`SSE SHUFPS`、`SSSE3/SSE4 0f 3a`）；调用到任何一个是 reason-4 trap，报告里的
  `; skipped ...` 行给出类别与拒绝编码的地址。
- 两个补丁已同时落到 x64lang 自己的 `main`（`~/x64lang`，2026-12-06）：
  `862a88c` 当前工作区（模块拆分 + block-leader dispatcher）→ `b86003d` c6os
  工具链快照（softmmu/x4d/signal/SMP）→ `f8047b5` stripped-entry → `bc79dcc`
  lift-opcode-gaps。`main` 的树与这里的重建逐字节相同，`C6C=... ./build.sh` 得到
  同一个 `build/x64lang`（sha256 `d28e9e27b50cc801bebdd5e45346df49a8bb8a7ea140447157ce16096d32d07d`），
  `./tests/run.sh` 跑同一套门禁。两个补丁仍保留在 `tools/x64lang/patches/` 作为记录。

## 5. 风险

- **合成边界是启发式**：`LF_SYNTH_NEAR_MAX=4096` 决策「冷块 vs 尾调用」；猜错时
  是 reason-4/8 trap（可靠诊断），不是静默错误。验收只看可观测行为。
- **FP 语义不在模型里**：`--lift-all` 把用到未建模 x87 形式的函数、以及用打包
  SSE FP 算术（`minps`/`maxps`/`sqrtps` 等）的函数整体跳过，因此 `printf %f` /
  `seq 1.5` 一类浮点 applet 在 guest 里 trap（reason 4，报告里带
  `x87 FP (unmodelled)` / `SSE FP arithmetic (unmodelled)` 与地址）；`echo`、
  `--list`、`sh`、`ls` 等不受影响。交付时必须把这一点写进用户文档，不能宣称
  "完整支持该镜像"。
- **`--lift-all` 大 IR**：stripped busybox 的 IR ~200 MB（1.1 MB 入口 ELF 会更大），
  `/tmp` 空间与链接时间（数百秒 + post-opt）是主要耗时；用 `C6X_GUEST_WORK` 指到大盘。
- **并发编辑**：worker 在同一个 worktree 上改互不相交的文件；最终验收由 integrator
  在全部完成后跑一次。
- **固件格式兼容**：`hardlink` 是 `kind:"file"` 的可选字段，不新增 kind，旧
  producer/consumer 不受影响；页面的 `image.json`（alpine）不含硬链接，行为不变。