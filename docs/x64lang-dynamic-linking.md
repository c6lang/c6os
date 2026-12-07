# x64lang 动态链接库 / 动态镜像支持（实测状态）

目标：让 `tools/x64-docker-guest.mjs` 能接受任意 x86_64 Docker 镜像（含
`PT_INTERP` + `DT_NEEDED` 的动态可执行文件），用 x64lang 把 main + 依赖
`.so` 一起 lift 成多模块 c6os wasm guest，页面可直接上传运行。

> **2026-12-07 实测结论：lift 这一层已经过了；阻塞点整体后移到运行期。**
> 在本机把 canonical lifter（`/media/winger/_dde_data/x64lang`，`main` =
> `51efc9f`）复制到 `/tmp/canon/tree` 重新编译后，`7267ec0` 声称的那次 lift
> **可以复现**：alpine 3.22 的 `/bin/busybox` + 它的 musl `libc.musl-x86_64.so.1`
> 用 `--lib … --lift-all --soft-mmu --backend=ir` 一次 lift 成功，`dispatcher=19765`、
> `skipped=0`（逐字节核对：IR 里没有一行 `; skipped `）。旧快照上那些解码/边界
> 失败（`cvtsd2si`、`unpcklpd`、x87 `logl`、`memset` 重叠）在 `main` 上**都已不再
> 出现**，本文件旧版把它们当作"第一个阻塞"的结论**已被推翻**。
>
> 现在真正的、可测量的阻塞只有一条链，而且**不在页面适配层**：lift 出来的程序在
> 静态 TLS / TCB 这一层跑不起来。裸 native 链接和页面（`web/x64-alpine`）里跑的是
> **同一个失败**：`x64lang: bad guest address 0x0000000000000000 width 8`，位置在
> musl `libc` 的 `__libc_start_main` 内联的 `__init_ssp`（`libc+0x414ff`）——它从
> GOT 槽 `libc+0xa1f88` 取 `__stack_chk_guard` 的地址，运行期这个槽是 **0**。
> 详细定位、以及补上 TCB 之后暴露出的第二个 null（`libc+0x37c86`），见 §5。

## 1. 实测输入与工具链

| 项 | 值 |
| --- | --- |
| 主程序 | `alpine:3.22` 的 `/bin/busybox`，808 712 B，sha256 `6dcd5f01…2fde1302`，`ET_DYN` PIE，`e_entry=0x6ed1`，`PT_INTERP=/lib/ld-musl-x86_64.so.1`，`DT_NEEDED=libc.musl-x86_64.so.1`，`DT_RELR` 200 B（1058 槽），`FLAGS_1=NOW PIE`，`.dynsym` 382 个 FUNC 里 375 个 `st_size=0`，**无 `PT_TLS`** |
| 依赖 DSO | 同一镜像的 `libc.musl-x86_64.so.1`（= `/lib/ld-musl-x86_64.so.1`），662 120 B，sha256 `6600020a…cb067552`，`SONAME=libc.musl-x86_64.so.1`，`DT_RELR` 48 B（82 槽），`.text` = `0x14080..0x6adfb`，`e_entry=0x6a9cf`（dynlinker 自举，**本次一次都没执行**），`.dynsym` 1613 个 FUNC 里 32 个 `st_size=0`，**无 `PT_TLS`** |
| 真二进制对照 | 同目录下 `./ld-musl-x86_64.so.1 --library-path . ./busybox echo hello` → `hello`，exit 0。同一对文件在真内核上完全正常，因此下面所有失败都是 lift/运行期的问题 |
| canonical lifter | `/media/winger/_dde_data/x64lang`，`main` = `51efc9f`（**未被本次工作改动**）；`cp -a` 到 `/tmp/canon/tree` 作为 scratch（29 MB，`build/` 已删） |
| c6c | `/home/winger/.local/bin/c6c`（`build.sh` 默认值指向 superc，本机可用前者） |
| lifter 产物（未打任何补丁） | `/tmp/canon/tree/build/x64lang` 23 376 856 B，sha256 `e25ab7070d2fb3e5f79486406df161ef5d61ea7633d935fded75845778561706` |
| lifter 产物（仅加 §5 的 scratch 探针） | 21 846 216 B，sha256 `9d3b7682dc562ab1de4ec40bb63b933c6d5b88fc9357c8489fa1aca837ce74f7` |
| 页面 | `web/x64-alpine`（本仓库 HEAD `69deb5b`），`node` 侧真实栈：`adapter.mjs` + `vfs.mjs` + `tty-*`，guest 二进制 `busybox-sh-uya.wasm` 未改动 |

### 1.1 补丁集判定（逐个 `patch --dry-run`，没有猜测）

canonical `main` 已经吸收了绝大多数补丁；`-p1` 是这些补丁的自然 `-p`，例外单独标注。
判定标准：dry-run 报 "Reversed (or previously applied)" = **已在 main**；hunk 全部
干净应用 = **可应用但 main 没有**；有 hunk/整文件失败 = **不适用**。

| 补丁 | 判定 |
| --- | --- |
| `callseed`、`dt-relr`、`identity-syscalls`、`jump-table`、`lift-opcode-gaps`、`stripped-entry`、`stripped-entry-original`、`tests-dt-relr-cache`、`tls` | **已在 main**（dry-run 全部报 Reversed） |
| `argv-env`（6 hunk）、`mremap`（12）、`signal-engine`（3） | **可应用，main 还没有**；但它们的 diff 多带一层路径（`x64lang/`、`a/`），`-p1` 会 "can't find file"，必须 `-p2` 才干净 |
| `smp-threads` | `-p2` 下 10 hunk 成功、**9 hunk 拒绝**——不适用 |
| `ctxswitch-setcontext`（`-p1` 6 hunk 失败）、`fault-signals`（23）、`flat-call-stack`（2）、`msg-sendmsg-recvmsg`（2）、`preempt-sched`（30）、`sigframe-rsp-parity`（2）、`socketpair`（3）、`sse-shufps`（5）、`softmmu-ceiling-windows`（4） | **不适用**：属于页面静态 guest 那条补丁链，基线不同；其中 `softmmu-ceiling-windows` 的 `machine.c6` hunk 已被 `soft_mmu_heap_size()`/`soft_mmu_mmap_size()` 取代，`sse-shufps` 的 `decode/sse.c6` 已被 `decode/sse_forms.c6` 取代 |

**结论：本次 lift 不需要任何补丁，`patch` 一行都不用打。** 这也回答了旧版 §1 的
"必须打 6 个补丁重建"——那是快照落后 20+ 个提交造成的。

## 2. lift 复现（一次成功）

简报里给的命令**现在会被拒绝**，因为 `--backend=direct` 已是默认，而
`--lib/--lib-path/--lift-all/--soft-mmu` 只属于 IR 路径的程序模型：

```
$ build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 --lift-all --soft-mmu -o /tmp/dynrt/bb.ll
x64lang: --lib/--lib-path belong to the IR path's program model (D3)      # exit 2
```

加上 `--backend=ir` 即成功：

```
$ build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
      --lift-all --soft-mmu --backend=ir --stats -o /tmp/dynrt/bb-stats.ll
x64lang: wrote /tmp/dynrt/bb-stats.ll (143061998 bytes of LLVM IR)
x64lang: stats functions=1916 instructions=94593 syscalls=503 traps=109 modules=2 relocs=1540 exports=1663 dispatcher=19765
```

- **`dispatcher=19765`，不是提交里写的 19762。** 差别来自 `7267ec0` 之后又落了
  `51efc9f`（soft-MMU 测试套件）和 `2c70d46`（interior-block 重入），多了 3 行
  dispatcher 表项；`skipped=0` 与提交声明**逐字一致**，可独立核对：
  `grep -c '^; skipped ' /tmp/dynrt/bb-stats.ll` → `0`。
- 同一对二进制在**非** soft-MMU 形状下也 lift 成功（`/tmp/dynrt/bb-plain.ll`，
  75 288 774 B），用来做 §3 的 1:1 对照。
- 提交 `7267ec0` 里**没有**在树内的 harness（canonical 树里没有任何测试引用 alpine
  动态 busybox），所以"native boot matches"这句只能靠 `scripts/build-wasm.sh --native`
  + lift 出来的 `@_start` 自己搭；本次就是这么做的（§3）。

## 3. NATIVE BOOT：四条命令，同一条诊断

`scripts/build-wasm.sh --native <ir> <out>` 链接出 `/tmp/dynrt/bb.native`
（8 775 072 B，1:1 输入形状）后，四条命令**全部**在打印任何 guest 输出之前退出：

```
=== busybox echo hello ===
x64lang: bad guest address 0x0000000000000000 width 8        # exit 134
=== busybox --list ===
x64lang: bad guest address 0x0000000000000000 width 8        # exit 134
=== busybox sh -c 'echo hi' ===
x64lang: bad guest address 0x0000000000000000 width 8        # exit 134
=== busybox df -h ===
x64lang: bad guest address 0x0000000000000000 width 8        # exit 134
```

gdb 定位（`break __x64_bad_addr`，同一二进制）：

```
#0  __x64_bad_addr (addr=0, width=8, write=…)      rdi=0 rsi=8
#1  x64_m1_00000000110414ff  (libc + 0x414ff, __libc_start_main 内联的 __init_ssp)
#2  x64_m1_0000000011026d40  (libc + 0x26d40, __init_libc)
#3  x64_m1_000000001104145d  (libc + 0x4145d, __libc_start_main)
#4  x64_m0_0000000010006ed1  (busybox e_entry 0x6ed1，模块 0 窗口 0x10000000)
```

`libc+0x414ff` 的机器码（`objdump -d`）：

```
414ff: 53                      push %rbx
41500: 48 85 ff                test %rdi,%rdi
41503: 74 2d                   je   41532
41505: 48 8b 1d 7c 0a 06 00    mov  0x60a7c(%rip),%rbx      # a1f88  ← GOT 槽
4150c: 48 89 fe                mov  %rdi,%rsi              ; entropy
4150f: ba 08 00 00 00          mov  $0x8,%edx
41514: 48 89 df                mov  %rbx,%rdi              ; dst = &__stack_chk_guard
41517: e8 1d 37 02 00          call 64c39 <memcpy>
4151c: c6 43 01 00             movb $0x0,0x1(%rbx)
41520: 48 8b 13                mov  (%rbx),%rdx
41523: 64 48 8b 04 25 00 00 00 mov  %fs:0x0,%rax
```

`rbx` 从 `libc+0xa1f88` 取出来就是 **0**，于是 `memcpy(dst=0, …)` 和
`mov (%rbx),%rdx` 都变成"地址 0、宽度 8"的访问——与诊断完全吻合（`rdi=0,rsi=8`）。
真 musl 运行同一个二进制时该槽是 `0x7ffff7ffd800`（即 `&__stack_chk_guard`），
所以这**不是**这个二进制自己的问题。

## 4. PAGE：在真实页面栈里启动同一个 guest

页面侧的 boot 用的是仓库里的真实适配层（`web/x64-alpine/web/adapter.mjs` +
`vfs.mjs` + `tty-host.mjs` + `tty-layout.mjs`）与真实固件
（`web/x64-alpine/c6os/build/wasm-load/c6os.wasm` + `image/manifest.json`），
没有走 `tests/check-full-applets-node.mjs`（它把 guest 硬编码成
`build/busybox-sh-uya.wasm`，不读 `GUEST`）。

**对照：页面栈本身是健康的。** 同一个 host、同一个发行目录：

```
$ node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
… PASS  list/ps/top/ifconfig -a/wget --help/ping --help        # exit 0
```

**动态 guest：**

```
$ node /tmp/probe-page.mjs /tmp/dynrt/bb-dyn.wasm web/x64-alpine -- busybox echo hello
rc=134 exitNr=231
stats={"traps":[{"kind":2,"pc":"0x0","pcValue":0,"bytes":"","name":"","pid":1,
                 "module":-1,"offset":"0x0","reason":8,"addr":"0x0"}]}
--- guest output ---
x64lang: bad guest address 0x0000000000000000 width 8
--- end ---
```

- **host 报的原文**：`x64lang: bad guest address 0x0000000000000000 width 8`；wasm
  trap → 页面侧 `rc=134`、`exitNr=231`。
- **trap 记录**：`kind=2`（BAD_ADDR）、`addr=0x0`、宽度 8、`reason=8`；
  `module=-1` / `offset=0x0` 是**设计如此**——`trap_record_fill` 对 kind 2 不做
  pc/符号捕获（`docs/m3-design.md §6.2`），所以这两个字段不能用来定位，必须靠
  §5 的探针。
- **导入面不是阻塞**：`bb-dyn.wasm` 只导入 `linux.syscall` 与
  `env.__x64_host_{argc,envc,env,arg,fork,wait4,execve}`，`adapter.mjs` 的
  `guestEnv` 全部提供，`instantiateGuest()` 的导入校验直接通过；guest 代码确实
  被执行到了（否则不会有 libc 里的诊断）。**`adapter.mjs` 本次不需要任何改动**，
  auxv/`AT_BASE`/模块窗口/TLS 这些"页面侧接线"里，前三个都没问题（见 §5）。

产物（全部在 `/tmp/dynrt/`，不进仓库）：`bb-dyn.wasm` 13 991 089 B
sha256 `f4043402…c2a60d2`（1:1+`--lift-all`，页面实测同一条诊断）。

## 5. 精确阻塞与最小修复

给 lifter 和 runtime 各加了**临时探针**（全部标了 `SCRATCH PROBE (not upstream)`，
只在 `/tmp/canon/tree` 里）：`@_start` 把主 `%x64.state` 存进 runtime 的
`@__x64_probe_st`，`__x64_bad_addr` 在诊断后追加 `pc/st/f2/f3/rbx/r14`。于是页面里
同一个失败可以精确到块和寄存器：

```
x64lang: bad guest address 0x0000000000000000 width 8 pc 0x000000001104151c
         st 0x0000000001014b18 f2 0x0000000000000246 f3 0x0
         rbx 0x0 r14 0x0
```

`pc=0x1104151c` = 模块 1（`libc.musl-x86_64.so.1`，窗口基址 `0x10000000`）+ `0x4151c`，
即 §3 那条 `call memcpy` 的返回地址；`rbx=0`。**页面和 native 是同一个失败**，
不是页面适配层的问题。

### 5.1 阻塞 G1（当前第一个）：`libc+0xa1f88` 的 GOT 槽运行期是 0

- 该槽应当是 `&__stack_chk_guard`。lift 确实发射了这条重定位：
  `@x64_reloc_addr` 第 **1438**/1540 行 = `0x110a1f88`，`@x64_reloc_value` 同一行
  = `0x110a4d68`（= 模块 1 窗口内的 `__stack_chk_guard`），`@x64_apply_relocs`
  对每一行都走 `x64_addr(addr, width)`（即通过窗口写），并且在 `@_start` 里排在
  guest 入口之前（`x64_load_image → x64_mmu_bootstrap → x64_apply_relocs →
  x64_apply_ifuncs → x64_init_stack → x64_init_program → guest _start`）。
- 但 guest 读回来是 0（`rbx=0`，native 1:1 与页面 soft-MMU 两种形状都是 0），
  所以问题在"写进去的值 guest 看不到"，不在解码、不在符号解析、不在 `AT_BASE`。
- **下一步（一个实验即可分辨）**：在 `@x64_apply_relocs` 返回后立刻 dump
  `0x110a1f88`（临时 printf 或对 1:1 native 链接下 `watch`）：若此刻已是
  `0x110a4d68`，则是之后被覆盖/重映射（查 `x64_init_program` 的 init 链与
  TLB/frame 失效）；若此刻仍是 0，则 `x64_addr` 的 miss 路径在建窗口时把该页
  物化成了零页，是 bootstrap 顺序 bug。

### 5.2 阻塞 G2（同一个根因的另一半）：没有任何东西创建 TCB，`%fs:0` 是 0

- 两个 ELF **都没有 `PT_TLS`**（`readelf -l` 逐段核过），也没有 loader 去建 TCB，
  而 musl 的自举代码假设 `%fs:0` 已经是线程指针（`__pthread_self()` 指向的
  TCB 首字自指）。
- 在 scratch 里给 `link_assign_tls` 加了一个 **TCB-only** 的临时开关
  （`X64LANG_RUNTIME_TP=1` → `tls_used=TLS_TCB_SIZE`, `tls_tp=TLS_BASE`），并让
  `x64_tls_setup` 写 `*(tp) = tp`（`%fs:0` 自指指针），重新 lift 出的
  `/tmp/dynrt/bb-sm-tp4.wasm`（sha256 `15709ddf…56a295`）在**页面里**前进到下一处：

```
x64lang: bad guest address 0x0000000000000000 width 8 pc 0x0000000011037c86
```

  `0x11037c86` = `libc+0x37c86`，机器码 `49 8b 1e` = `mov (%r14),%rbx`，
  在 musl 的 TLS/DSO 链表遍历里（`0x37c20`），调用点 `libc+0x6acac`
  （`mov 0x3a251(%rip),%rdi # a4f08; call 0x37c20; … movq $0,a4f08`）。
  全局 `libc+0xa4f08` 在 lift 出来的进程里是 0（真 musl 是 `0x7ffff7ffd800`），
  而它**不在** `DT_RELR` 覆盖范围内（RELR 只覆盖 `0xa1aa0..0xa23d0`，82 槽），
  所以这不是漏掉的相对重定位，而是"loader/libc 自举代码本来会初始化它"——
  这段自举在整程序 lift 里不执行。
- **最小修复（两行 + 两行，owner = lifter/runtime 维护者）**：
  1. `x64_tls_setup` 无条件建 TCB（即使 `tls_size==0`）：`TP = TLS_BASE`，
     `*(i64*)x64_addr(TP,8) = TP`（`%fs:0` 自指），并把 TCB 的
     `dtv`/`self` 槽清零；`link_assign_tls` 里"没有任何模块有 `PT_TLS` 就跳过"
     这个 early-out 要保留 TCB 部分。
  2. `%fs:0x28`（canary 槽）的初始化交给 MSR/TCB 侧，不要指望 `__init_ssp` 跑通。

### 5.3 已经排除的候选（都有实测）

| 候选 | 实测 |
| --- | --- |
| 解码 / 边界（旧版 T1..T5） | **已消除**：`main` 上一次 lift 成功（§2），`cvtsd2si`/`unpcklpd`/`logl`/`memset` 重叠均不再出现 |
| `AT_BASE=0` prelude | **不涉及**：动态 busybox 的 `_start` 是 busybox 自己的 `0x6ed1`，libc 的 dynlinker 入口 `0x6a9cf` 一次都没执行；`AT_BASE` 只对"真跑 loader"的路线有意义 |
| 页面导入面 / `adapter.mjs` | **不是阻塞**：`linux.syscall` + 7 个 `__x64_host_*` 全部被 `guestEnv` 提供（§4） |
| auxv / 模块窗口（reason 4） | **不是阻塞**：`stats` 里的 109 行 trap 是 `--lift-all` 登记下来的未建模函数（survey skip），本次运行执行的 libc 代码没有落在其中；失败点是普通指令 |
| TLS 解码（`%fs:` 偏移、`TPOFF`） | **不是阻塞**：`%fs:0`/`%fs:0x28` 都正确解码成 base+offset 访问；错的是 base 是 0 |
| 漏掉的 `DT_RELR` 行 | **不是**：`libc+0xa4f08` 不在 RELR 范围；G1 那条 GLOB_DAT 也确实发射了（1438 行） |
| 符号解析 / SONAME | **不是**：模块 1 的 1663 个导出与 1540 条重定位全部落表 |

## 6. 复现命令（全部在 `/tmp`，不碰仓库）

```sh
# 1) lifter：canonical main 的 scratch 副本（不要改 /media/winger/_dde_data/x64lang）
cp -a /media/winger/_dde_data/x64lang /tmp/canon/tree && rm -rf /tmp/canon/tree/build
cd /tmp/canon/tree && C6C=/home/winger/.local/bin/c6c sh ./build.sh
sha256sum build/x64lang     # e25ab707…61706（未打补丁）

# 2) lift（注意必须 --backend=ir）
./build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
    --lift-all --soft-mmu --backend=ir --stats -o /tmp/dynrt/bb-stats.ll
grep -c '^; skipped ' /tmp/dynrt/bb-stats.ll        # 0

# 3) native 参考链接 + 四条命令（全部 exit 134）
sh scripts/build-wasm.sh --native /tmp/dynrt/bb-plain.ll /tmp/dynrt/bb.native
/tmp/dynrt/bb.native echo hello
/tmp/dynrt/bb.native --list
/tmp/dynrt/bb.native sh -c 'echo hi'
/tmp/dynrt/bb.native df -h

# 4) 页面 guest（wasm32 + soft-MMU + linux ABI）
cd <repo> && sh tools/x64lang/build-guest-fast.sh --ir /tmp/dynrt/bb-stats.ll \
    --out /tmp/dynrt/bb-dyn.wasm --opt O1 --split 4 --jobs 4 \
    --runtime-dir /tmp/canon/tree/wasm
node /tmp/probe-page.mjs /tmp/dynrt/bb-dyn.wasm web/x64-alpine -- busybox echo hello

# 5) 对照：页面栈自身健康
node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
```

`build-guest-fast.sh` 从 143 MB 的 soft-MMU IR 出 13.3 MB wasm 约 120 s
（`--split 4 --jobs 4`，内容哈希缓存 `~/.cache/x64lang-wasm`）。

## 7. M2 正面对照（机制仍然成立，别混为一谈）

手工构造的动态对（`dmain` ET_DYN + `PT_INTERP` + `NEEDED libfoo.so`，
`libfoo.so` 导出 `foo`）经 `--lib libfoo.so --lift-all --soft-mmu` →
modules=2、relocs=1、exports=1，wasm 在真实 Node host 上 exit 0、stdout 15 字节
逐字节一致。**多模块机制成立**；本期结论是：真实 Alpine 的那一对二进制在
**运行期**卡在 TCB/GOT 两处（§5），而不是文档旧版说的解码/边界。

## 8. 分阶段（更新状态）

1. **DT_RELR / stripped 入口 / DSO 边界 / SSE2 覆盖** — **完成**（canonical
   `main` 全含；本次 lift 不适用任何补丁，§1.1、§2）。
2. **静态多 DSO 启动验证** — **lift 完成、boot 阻塞**：`busybox echo hello`、
   `--list`、`sh -c 'echo hi'`、`df -h` 四条命令都在 guest 打印任何输出前
   exit 134（§3、§4），阻塞点 = §5.1 的 GOT 槽 + §5.2 的 TCB。
3. **Docker 动态镜像管线** — 未开始；`tools/x64-docker-guest.mjs` 仍拒绝
   `PT_INTERP`（拒绝信息引用本文件的实测阻塞）。
4. **运行时补齐** — 部分开始：ir 路径的 reloc 表/MMU/`x64_tls_setup` 都在，
   缺 TCB 与 `%fs:0` 自指（§5.2）；GOT 写入可见性待查（§5.1）。
5. **页面/固件集成** — **页面侧无阻塞**：适配层不需要改动，动态 guest wasm 能
   加载、能跑到 libc 里并给出明确诊断（§4）。

## 9. 验收命令（lift 已可达，boot 仍不可达）

```sh
node tools/x64-docker-guest.mjs alpine:3.22 --exe /bin/busybox \
     --out /tmp/busybox-dyn.wasm --json
GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
```

第二条今天会 FAIL（`GUEST` 也还不被那个脚本读取——那是 §8.5 之外的独立小改动，
见 `web/x64-alpine/tests/check-agent-argv.mjs` 里已支持 `GUEST` 的写法）。

## 10. 风险

- §5.1 的"写进去看不到"如果落在 MMU 的 frame/TLB 失效上，影响面会超出动态
  guest：需要同时回归静态镜像（`web/x64-alpine/build/**` 逐字节相同）。
- TCB-only 的 TLS 种子（§5.2）会改变 `TP`、`%fs:0`、stack canary 三处的既有约定，
  必须和 `docs/m2-design.md §13` 的静态 TLS 模型对齐后再落地。
- 真实 DSO 的代码覆盖仍是长期工作：musl `.text` 92 101 条指令里 x87 3 438 条按
  设计不入模型（现在被 `--lift-all` 登记成 reason-4 trap，不再是硬错误）；
  IFUNC/versioning 仍未动。
- 动态镜像的 rootfs 仍需随固件提供（`.c6img.gz`），否则运行时缺库。

## 11. 与旧版结论的差异（避免误引）

旧版（快照 `/tmp/base-x64lang`，lifter 14 576 902 B）写着"第一个硬失败是
`cvtsd2si`，随后是 `unpcklpd`、x87 `logl`、`memset` 重叠，所以页面今天不能跑"。
那段**每一级都在 `main` 上被修掉了**：今天的第一个失败在**运行期**，是一条
`x64lang: bad guest address 0x0 width 8`，位置 `libc+0x414ff/0x4151c`（§3、§5.1），
第二个在 `libc+0x37c86`（§5.2）。旧版的 §2/§4/§5 因此只保留为历史记录，
不应再被引用为现状。