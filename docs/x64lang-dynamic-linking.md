# x64lang 动态链接库 / 动态镜像支持（实测状态）

目标：让 `tools/x64-docker-guest.mjs` 能接受任意 x86_64 Docker 镜像（含
`PT_INTERP` + `DT_NEEDED` 的动态可执行文件），用 x64lang 把 main + 依赖
`.so` 一起 lift 成多模块 c6os wasm guest，页面可直接上传运行。

> **2026-12-07 第二轮实测结论：动态 busybox 已经能跑出 guest 输出，"boot 阻塞"
> 从 1 条变成 0 条，剩下的是 3 条互不相同的功能缺口（§5.4）。**
>
> 上一轮把 lift 那层做完了，并把运行期阻塞挂在两处（G1 = 没有 TCB，`%fs:0` 是 0；
> G2 = `libc+0xa4f08` 是 0）。本轮在 canonical lifter（`/media/winger/_dde_data/x64lang`，
> `main` = `51efc9f`，从未被改动）的 `/tmp/canon2/tree` 副本上把两处都修掉，并按
> "walking stops" 又抓到第三条（G3 = 动态镜像的函数指针表没有被 discovery 播种）。
> 三条都落成补丁，见 §7 与 `tools/x64lang/patches/`：
>
> | 补丁 | 修的东西 | 失败点 |
> | --- | --- | --- |
> | `tls-tcb.patch` | 没有任何模块带 `PT_TLS` 时也要建 TCB、写 `%fs:0` 自指 | `bad guest address 0x0 width 8` @ `libc+0x4151c` |
> | `loader-seed-musl-dso-list.patch` | 发布 musl ld.so 自己会写的那一个 loader 数据字 | `bad guest address 0x0 width 8` @ `libc+0x37c86` |
> | `dyn-fnpointer-seed.patch` | 动态镜像从 `R_X86_64_RELATIVE`/`DT_RELR` 槽播种函数入口 | `guest trap … reason 4` @ `busybox+0x73805` |
> | `native-argv0.patch` | native 参考实现的 `argv[0]` 可编译期覆盖（仅为验收） | `x64lang: applet not found`（guest 自己的诊断） |
>
> 修完之后 native 四条命令的实测（§3）：`echo hello` **完全一致**；
> `sh -c 'echo hi'` **打印一致但随后 reason-4 trap**；`--list` **内容逐字节一致但
> 写在 fd 2**；`df -h` 仍是一条 null 访问（`libc mbsrtowcs` 里）。页面侧本轮没有
> 重跑（§4 的结论仍是上一轮的：适配层不是阻塞）。
>
> **第三轮（§12，直出后端）：默认后端 `--backend=direct` 已经能把静态
> `busybox` 直接编码成 wasm32（无 clang，43 040 512 B，`unsupported_insns=0`），
> 并从 Node 宿主跑出 `echo hello` / `--list` / `sh -c 'echo hi'` / `df -h`
> 四条命令；动态镜像在直出后端仍被 CLI 按名字拒绝（D3 program model，§12.3），
> 所以 §1–§11 那条 IR + clang 的路仍然有效，两条路并存。**

## 1. 实测输入与工具链

| 项 | 值 |
| --- | --- |
| 主程序 | `alpine:3.22` 的 `/bin/busybox`，808 712 B，sha256 `6dcd5f01…2fde1302`，`ET_DYN` PIE，`e_entry=0x6ed1`，`PT_INTERP=/lib/ld-musl-x86_64.so.1`，`DT_NEEDED=libc.musl-x86_64.so.1`，`DT_RELR` 200 B（1058 槽），`FLAGS_1=NOW PIE`，`.dynsym` 382 个 FUNC 里 375 个 `st_size=0`，**无 `PT_TLS`** |
| 依赖 DSO | 同一镜像的 `libc.musl-x86_64.so.1`（= `/lib/ld-musl-x86_64.so.1`），662 120 B，sha256 `6600020a…cb067552`，`SONAME=libc.musl-x86_64.so.1`，`DT_RELR` 48 B（82 槽），`.text` = `0x14080..0x6adfb`，`e_entry=0x6a9cf`（dynlinker 自举，**至今一次都没执行**），**无 `PT_TLS`** |
| 真二进制对照 | `./libc.musl-x86_64.so.1 ./busybox <cmd>` → 与 Docker 一致；本轮所有"一致/不一致"都是跟它逐字节比 |
| canonical lifter | `/media/winger/_dde_data/x64lang`，`main` = `51efc9f`（**未被本次工作改动**）；`cp -a` 到 `/tmp/canon2/tree` 作为 scratch |
| c6c | `/home/winger/.local/bin/c6c`（本机可用） |

### 1.1 §7 四个补丁在 main 上的判定

`51efc9f` 已经吸收了上一轮列出的绝大多数补丁（`callseed`、`dt-relr`、
`identity-syscalls`、`jump-table`、`lift-opcode-gaps`、`stripped-entry`、
`tls`、`tests-dt-relr-cache` 的 dry-run 都报 Reversed），所以**本轮四个补丁是
新的**，它们都在 `51efc9f` 上干净应用（§7.1 有逐条 `patch -p1` 的链式校验）。

## 2. lift 复现

```
$ /tmp/canon2/tree/build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
      --lift-all --backend=ir --stats -o /tmp/dynrt/bb4-plain.ll
x64lang: wrote /tmp/dynrt/bb4-plain.ll (185725755 bytes of LLVM IR)
x64lang: stats functions=4192 instructions=273117 syscalls=504 traps=294 modules=2 relocs=1541 exports=1663 dispatcher=57305
```

| 形状 | 产物 | stats |
| --- | --- | --- |
| 未打 §7 的 4 个补丁（上一轮） | `bb-stats.ll` 143 061 998 B（soft-MMU） | functions=1916 instructions=94593 traps=109 **relocs=1540** dispatcher=19765 |
| 只打 `tls-tcb` + `loader-seed-…` | `bb3-plain.ll` 75 289 864 B（1:1） | functions=1916 instructions=94593 traps=109 **relocs=1541** dispatcher=19765 |
| 再打 `dyn-fnpointer-seed` | `bb4-plain.ll` 185 725 755 B（1:1） | **functions=4192 instructions=273117 traps=294 dispatcher=57305** |

- `relocs` 从 1540 变 1541 是 `loader-seed` 那一行（`libc+0xa4f08 ← libc+0xa4800`），
  它和其它数据重定位走同一条 `@x64_apply_relocs`。
- `functions`/`dispatcher` 涨 2.2/2.9 倍是 `dyn-fnpointer-seed` 的必然结果：
  动态 busybox 有 **462/1058** 个 RELR 槽装的是 `.text` 地址（`applet_main[]`
  一项一个 applet），补上之后这些函数才进 dispatcher。
- `traps` 从 109 涨到 294 同样是"多发现 = 多登记"：`--lift-all` 把新发现但属于
  x87/AVX 家族的函数记成 skip，不是新失败。
- 逐字节核对没有跳过：`grep -c '^; skipped ' bb4-plain.ll` → `0`。

## 3. NATIVE BOOT：四条命令的实测（本轮）

`scripts/build-wasm.sh --native` 的链接行 + 一个编译期 `argv[0]`
（`native-argv0.patch`，否则 native 参考实现固定 `argv[0]="x64lang"`，busybox 只会
回一句 `applet not found`，见 §5.4）：

```sh
clang -O2 -Wno-override-module -fno-builtin -nostdlib -static \
      -Wl,-e,x64_native_entry -DX64_ARGV0='"busybox"' \
      /tmp/dynrt/bb4-plain.ll wasm/x64_runtime.c -o /tmp/dynrt/busybox4
```

| 命令 | 结果 | 与真 musl `ld.so` 对照 |
| --- | --- | --- |
| `busybox echo hello` | `hello`，**rc=0** | 一致 |
| `busybox sh -c 'echo hi'` | `hi`（正确）然后 `guest trap at 0x0000000010047ed9 reason 4 (unknown control-flow target)`，rc=132 | 输出一致，退出码不一致 |
| `busybox --list` | 304 行、与 `./libc.musl-x86_64.so.1 ./busybox --list` **`cmp` 逐字节相同**，但写在 **fd 2**（对照：fd 1） | 内容一致，fd 不一致 |
| `busybox df -h` | `bad guest address 0x0 width 8`，rc=134；`#1 libc+0x16ec0 (mbsrtowcs)` | 不一致 |

另外 `busybox printf 'PF\n'` 也是 rc=1、无输出（同一类 stdio 缺口，未定位）。

所以"guest 打印输出"这条目标已经达到（`echo hello`、`sh -c` 都打印了正确内容），
剩下的是 §5.4 的三条功能缺口，不再是 boot 阻塞。

## 4. PAGE：适配层仍然不是阻塞

上一轮在真实页面栈（`web/x64-alpine/web/adapter.mjs` + `vfs.mjs` + `tty-*.mjs`
+ 固件）里跑过 13.99 MB 的 `bb-dyn.wasm`，得到的是与 native **同一条**诊断，
导入面全部被 `adapter.mjs` 的 `guestEnv` 满足（`linux.syscall` + 8 个
`__x64_host_*`），`instantiateGuest()` 的导入校验直接通过，**页面适配层不需要
改动**。本轮没有重跑页面：`dyn-fnpointer-seed` 把 1:1 IR 从 75 MB 涨到 185 MB，
soft-MMU 形状与 wasm 产物需要重新出（`build-guest-fast.sh --split 4 --jobs 4`
的缓存也失效），这一步与 §5.4 的功能缺口无关，单独一轮再做。

## 5. 三个运行期阻塞的定位与修复

### 5.1 G1（已修）：没有任何东西建 TCB，`%fs:0` 是 0

- 上一轮的判断"`libc+0xa1f88` 的 GOT 槽运行期是 0"**是错的**。本轮用
  `watch *(unsigned long*)0xdaa6d8`（= `&x64_mod_1 + 0xa1f88`）实测：该槽由
  `@x64_apply_relocs` 在 `pc=0x401462` **写过一次**，值 `0x110a4d68`
  （= 模块 1 窗口里的 `__stack_chk_guard`），之后到 `__init_ssp` 读回时仍然是
  `0x110a4d68`。**重定位没有丢，MMU 也没有吞写。**
- 真正的失败在**下一条指令**：`pc=0x1104151c`（`c6 43 01 00`）之前的那次
  `call memcpy` 里 `rdi=0`——`rdi` 来自 `mov %rdx,0x28(%rax)` 那条链上的
  `mov %fs:0x0,%rax`，而 `%fs` 基址是 **0**（两个 ELF 都没有 `PT_TLS`，
  `link_assign_tls` 直接 early-out，`@x64_tls`/`@x64_tls_tp`/`x64_tls_setup`
  一个都没发射）。`__init_ssp` 先把 canary 写进 `%fs:0x28`、再 `memcpy` 进
  `&__stack_chk_guard`，所以先在 `dst=0` 上炸。
- **修复**（`tls-tcb.patch`）：`x64.link` 新增 `set_force_tcb()/force_tcb()`，
  由 lift 在"整动态程序"模式下置位（`lift_all || module_like`），
  `link_assign_tls` 对这种程序发布 TCB-only 布局（`tls_used = TLS_TCB_SIZE`、
  `tls_tp = TLS_BASE`）；`x64_tls_setup` 在设 FS 基址之前把 TCB 首字写成自指
  （`%fs:0 = TP`）并清掉 `__init_tp(__copy_tls(mem))` 会清的槽。
- **验证**：`fs_base = 0x20000000`、`*(u64*)&x64_tls = 0x20000000`、
  `tp+8/0x10/0x28` 为 0；失败的 pc 从 `libc+0x4151c` 前进到 `libc+0x37c86`。

### 5.2 G2（已修）：`libc+0xa4f08` 是 ld.so 自己写的 loader 数据

- 新失败点 `libc+0x37c86`（`49 8b 1e` = `mov (%r14),%rbx`，`r14=[libc+0xa4f08]=0`），
  调用点 `libc+0x6acac`：`mov 0x3a251(%rip),%rdi # a4f08; call 0x37c20`。
  `libc+0x37c20` 按 dso 的 dynamic 向量跑一遍 `DT_INIT`（tag 位 12 →
  `call *%rdx`）和 `DT_INIT_ARRAY`（tag 位 25 → 循环 `call *-0x8(%r15)`），
  用 `0xa9/0xd0` 两个标记保证只跑一次——也就是 **`__libc_start_main` 在 `main`
  之前调的那次"把所有还没初始化的 dso 初始化掉"**。
- 真 musl 里这个字是 **`0x7ffff7ffd800` = `libc+0xa4800`**（本次 gdb 实测：
  `base=0x7ffff7f59000`，`[a4f08]=0x7ffff7ffd800`，`%fs` = `0x7ffff7ffdb28`
  = `libc+0xa4b28`，都是 libc 自己的 .bss）。写入者是 `__dls3`
  （`mov %rax,0x6b4c0(%rip) # a4f08`，`libc+0x39a41`），**而这段自举在整程序
  lift 里不执行**——所以这不是漏掉的重定位（`0xa4f08` 也不在 RELR 覆盖的
  `0xa1aa0..0xa23d0` 里）。
- **修复**（`loader-seed-musl-dso-list.patch`）：新增 `src/x64/link/seed.c6`，
  把 load-time 数据域里"真实 ld.so 会算"的字作为一行 loader seed 附到
  `@x64_apply_relocs` 的表尾：`libc+0xa4f08 ← libc+0xa4800`。值是 ld.so 自己
  的那个指针（`&builtin_dsos`），而那 8 个字节在镜像里是 0 = **空表**，正是
  本模型该有的状态：`@x64_init_program` 已经在 guest 入口之前跑完了每个模块的
  `DT_INIT`/`DT_INIT_ARRAY`，所以这条遍历应该什么都找不到。row 只对
  musl 命名的 libc/loader 模块生成，且要求模块镜像真的覆盖这两个偏移。
- **验证**：`relocs 1540 → 1541`，表尾一行 `(285888264 ← 285886464)`；
  在 gdb 里把该字手写成 `0x110a4800` 之后 guest 就跑到了 busybox 代码里
  （当时 argv[0] 还是 `x64lang`，所以它回的是 `applet not found`）。
- **没有做的事（写清楚，不糊）**：loader 的其余 dso 记账（`struct dso` 对象本身、
  fini 链表 `libc+0xa4f60`、`dlopen`/`dl_iterate_phdr`/`dladdr` 的状态）仍然没有
  建模，静态 loader 模型没有 dso 对象可发布。

### 5.3 G3（已修）：动态镜像的函数指针表没有被播种

- G2 修完、argv[0] 修完之后的第一条失败：
  `guest trap at 0x0000000010073805 reason 4 (unknown control-flow target)`。
  `busybox+0x73805` 是一段正常函数序言（`push %r15; push %r14; …`），
  它是 `run_applet_no_and_exit` 通过 `applet_main[applet_no]` 间接调用的那个
  applet 入口。
- 为什么没被 lift：`discover.c6` 的两趟数据表扫描（绝对字、相对 32 位跳表）
  **都只对 `ET_EXEC` 开**，理由写在代码里——动态镜像的指针槽放的是重定位
  addend，直接读文件字节就是在猜。实测：busybox 的 1058 个 RELR 槽里有 **462**
  个值是 `.text` 地址（`applet_main[]` 就在 `.data.rel.ro`，`0xc2820…`），
  而 `0x73805` 就是其中之一。
- **修复**（`dyn-fnpointer-seed.patch`）：新增 `lf_seed_dynamic_pointers()`，
  读**重定位声明的值**而不是文件字节（`R_X86_64_RELATIVE` 的 `r_addend`，
  `DT_RELR` 展开后就是同一类行），套用 `ET_EXEC` 那套规则：sized `STT_FUNC`
  入口 = 硬种子；落在已 lift 函数内部 = 额外块标签；无符号的 stripped 映像 =
  可选的合成入口（`lf_try_synth_seed`）。位置在 `lf_seed_stripped_pointers`
  旁边（可达集已知之后）。
- **验证**：`busybox+0x73805` 有了自己的 lift body，`functions 1916 → 4192`、
  `dispatcher 19765 → 57305`，这条 reason-4 不再出现。

### 5.4 剩下的三条功能缺口（未修，均已有精确定位）

| 缺口 | 现象 | 定位 |
| --- | --- | --- |
| F1 `df -h` | `bad guest address 0x0 width 8`，rc=134 | `#1 libc+0x16ec0 mbsrtowcs` ← `#2 libc+0x57042 mbstowcs` ← `busybox+0x9c35a`；`rdi=0`，是 musl 里某个 `MB_CUR_MAX`/locale 结构解引用还是 lift 读错全局，尚未分辨 |
| F2 `sh -c` 退出路径 | 先打印 `hi`，再 `reason 4` @ `busybox+0x47ed9`，rc=132 | `0x47ed9` 是某个间接目标，需在新的 4192 函数集上重新看它是不是 skip 家族（x87/AVX）或又一个未播种的指针表 |
| F3 `--list`/`printf` 走错 fd | `--list` 304 行逐字节正确但写在 fd 2；`printf 'PF\n'` rc=1 无输出 | 同一份 `stdout` FILE 在 `echo` 路径上是 fd 1（`echo hello >f` 落在 f 里），说明不是 FILE 对象错，而是这两条 applet 路径上还缺别的状态；待查 |

这三条与 §5.1–§5.3 不是同一类问题：前三条是"loader 该做的数据/发现没有做"，
F1–F3 是"libc 运行期状态/未建模函数"。它们都不再挡住 guest 启动。

### 5.5 已经排除的候选（都有实测）

| 候选 | 实测 |
| --- | --- |
| 解码 / 边界（旧版 T1..T5） | **已消除**：`main` 上一次 lift 成功，`cvtsd2si`/`unpcklpd`/`logl`/`memset` 重叠都不再出现 |
| GOT 槽写入不可见 / MMU 吞写（上一轮 §5.1） | **不成立**：watchpoint 证明 `0x110a1f88 = 0x110a4d68` 且一直被读到；真正的 0 是 `%fs` 基址 |
| `AT_BASE=0` prelude | **不涉及**：libc 的 dynlinker 入口 `0x6a9cf` 一次都没执行 |
| 页面导入面 / `adapter.mjs` | **不是阻塞**：`linux.syscall` + 8 个 `__x64_host_*` 全部被 `guestEnv` 提供 |
| TLS 解码（`%fs:` 偏移、`TPOFF`） | **不是**：`%fs:0`/`%fs:0x28` 都正确解码成 base+offset，错的是 base |
| 符号解析 / SONAME | **不是**：模块 1 的 1663 个导出与 1540 条重定位全部落表 |

## 6. 复现命令（全部在 `/tmp`，不碰仓库）

```sh
# 1) lifter：canonical main 的 scratch 副本 + 本轮四个补丁
cp -a /media/winger/_dde_data/x64lang /tmp/canon2/tree && rm -rf /tmp/canon2/tree/build
cd /tmp/canon2/tree
for p in tls-tcb loader-seed-musl-dso-list native-argv0 dyn-fnpointer-seed; do
    patch -p1 --no-backup-if-mismatch < <repo>/tools/x64lang/patches/$p.patch
done
C6C=/home/winger/.local/bin/c6c sh ./build.sh

# 2) lift（1:1 形状，native 用这个）
./build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
    --lift-all --backend=ir --stats -o /tmp/dynrt/bb4-plain.ll
grep -c '^; skipped ' /tmp/dynrt/bb4-plain.ll        # 0

# 3) native + 四条命令（argv[0] 用编译期开关给成 "busybox"）
clang -O2 -Wno-override-module -fno-builtin -nostdlib -static \
      -Wl,-e,x64_native_entry -DX64_ARGV0='"busybox"' \
      /tmp/dynrt/bb4-plain.ll wasm/x64_runtime.c -o /tmp/dynrt/busybox4
/tmp/dynrt/busybox4 echo hello                       # hello, rc=0
/tmp/dynrt/busybox4 sh -c 'echo hi'                  # hi，然后 §5.4 F2 的 trap
/tmp/dynrt/busybox4 --list                           # 304 行，§5.4 F3 的 fd
/tmp/dynrt/busybox4 df -h                            # §5.4 F1 的 null 访问

# 4) 对照：真 musl ld.so
cd /tmp/dyn && ./libc.musl-x86_64.so.1 ./busybox echo hello
```

## 7. 本轮补丁（`tools/x64lang/patches/`）

| 补丁 | 文件 | 说明 |
| --- | --- | --- |
| `tls-tcb.patch` | `src/x64/link.c6`、`src/x64/link/tls.c6`、`src/x64/lift/dispatch.c6`、`wasm/x64_runtime.c` | §5.1 |
| `loader-seed-musl-dso-list.patch` | `src/x64/link/seed.c6`（新）、`src/x64/link.c6`、`src/x64/lift/relocs.c6` | §5.2 |
| `native-argv0.patch` | `wasm/x64_runtime.c` | §5.4 的验收前提：native 参考实现 `argv[0]` 固定为 `x64lang`，加一个编译期覆盖（默认不变） |
| `dyn-fnpointer-seed.patch` | `src/x64/lift/discover.c6`、`src/x64/lift/plt.c6` | §5.3 |

### 7.1 补丁链校验

四个补丁按上表顺序 `patch -p1` 叠在 `51efc9f` 的干净树上，结果与产生它们的
`/tmp/canon2/tree` **逐文件相同**（`diff -r` 无输出）；每个补丁开头的注释写明
它修什么、失败点（pc/地址）、以及怎么验。

## 8. 分阶段（更新状态）

1. **DT_RELR / stripped 入口 / DSO 边界 / SSE2 覆盖** — **完成**。
2. **静态多 DSO 启动验证** — **boot 通了**：guest 能打印输出（§3），
   四条命令里 2 条输出一致、1 条内容一致但 fd 不同、1 条仍 null 访问。
3. **Docker 动态镜像管线** — 未开始；`tools/x64-docker-guest.mjs` 仍拒绝
   `PT_INTERP`。直出后端（默认后端）今天只吃单模块静态程序，`--lib`/`--rtld`
   被 `run_direct()` 按名字拒绝——这是 D3，见 §12.3–§12.4；在那之前动态镜像
   只能走 `--backend=ir`。
4. **运行时补齐** — TCB/`%fs:0`、loader 数据 seed、动态函数指针播种都已落补丁；
   剩 §5.4 的 F1–F3。
5. **页面/固件集成** — 页面侧无阻塞（上一轮结论，本轮未重跑，见 §4）。

## 9. 验收命令与今天的结果

```sh
node tools/x64-docker-guest.mjs alpine:3.22 --exe /bin/busybox \
     --out /tmp/busybox-dyn.wasm --json
GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
```

第一条仍被管线拒绝（第 3 阶段未开始）；第二条今天仍 FAIL，而且
`check-full-applets-node.mjs` 还不读 `GUEST`（`check-agent-argv.mjs` 里有现成
写法）。native 侧的四条命令见 §3。

## 10. 风险

- `loader-seed-musl-dso-list` 的两个偏移是 musl 1.2 的布局，只对名字里带
  `musl` 且镜像覆盖这两个字的模块生效；换一个 musl 版本就**静默不生效**而不是
  写坏（§5.2 末段），但也不会自动适配——真要支持第二个 libc，得把 seed 表变成
  按符号/版本识别。
- `dyn-fnpointer-seed` 让 IR 涨了 2.5 倍（75 → 185 MB）。soft-MMU 形状、wasm
  分片和 `build-guest-fast.sh` 的缓存都要重新估时；页面回归
  （`web/x64-alpine/build/**` 逐字节相同）本轮没重跑。
- `%fs:0x28` 的 canary 现在由 guest 自己的 `__init_ssp` 写（TCB 已存在），
  和 `docs/m2-design.md §13` 的静态 TLS 模型一致；但 TCB-only 布局只对
  "整动态程序"打开，静态镜像产物不变。
- musl `.text` 里 x87/AVX 家族仍按设计不入模型（现在被 `--lift-all` 登记成
  reason-4 trap，共 294 条）；`df`/`sh` 的残缺口里有没有落在这些函数上的，
  §5.4 已经给了下一步要看的位置。

## 11. 与旧版结论的差异（避免误引）

- 旧版说"第一个硬失败是 `cvtsd2si`/`unpcklpd`/`logl`/`memset` 重叠"——都在 `main`
  上修掉了。
- 上一版说"第一个运行期阻塞是 `libc+0xa1f88` 的 GOT 槽运行期是 0"——**错**，
  §5.1 有 watchpoint 实测；真正的 0 是 `%fs` 基址。
- 上一版说"G2 是 loader 本来会初始化它，lift 不执行"——**对**，本轮把它做成了
  一行 loader seed，并顺带发现第三条（G3，动态镜像的函数指针表）。

## 12. 直出后端（默认）在两种镜像上的实测

`x64lang` 的默认后端是 `src/x64/wasm/` 里的 **x86-64 → wasm32 直出编码器**：
命令行里没有 `clang`、没有 `opt`、没有 `wasm-ld`、没有 `wasm-opt`，`-o` 直接写
`.wasm`，整条链路是一次纯函数（ELF 字节 → wasm 字节）。`--backend=ir` 才是
本文 §2–§11 那条 IR + clang 的旧管线。

### 12.1 静态镜像：四条命令全部跑通

```sh
# PATH 里没有 clang（本机 clang 在 /usr/lib/llvm-19/bin/clang，/usr/bin 里只有
# clang-19，所以 `command -v clang` 在这个 PATH 下失败，构建不可能碰到它）
$ PATH=/usr/bin:/bin /tmp/directl/build/x64lang /tmp/bb/busybox \
      -o /tmp/dynrt/bb-direct.wasm --soft-mmu --stats
x64lang: wrote /tmp/dynrt/bb-direct.wasm (43040512 bytes of wasm)
x64lang: stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216
         bytes=43040512 structured=2751 dispatcher=1165 reachable=3916 plan=3932
         direct_functions=3916 direct_insns=273379 unsupported_insns=0
x64lang: stats coverage=82 opcodes
x64lang: stats soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424
```

输入 `/tmp/bb/busybox` 是**静态**链接的 1 145 088 B x86-64 ELF（`file` 报
"statically linked"，和 `alpine:3.22` 镜像里的 `/bin/busybox` 不是同一份）。
四条命令都用 `--argv` 把进程参数烧进模块（直出后端没有 `PT_INTERP`，启动栈
是 lift 期生成的），宿主是 lifter 自带的 `tests/direct_host.mjs`：

| 命令 | 结果 |
| --- | --- |
| `--argv busybox,echo,hello` | stdout `hello\n`，rc 0，与 native `/tmp/bb/busybox echo hello` 逐字节相同 |
| `--argv busybox,--list` | 404 行，与 native `/tmp/bb/busybox --list` **逐字节相同**（`diff -q` 无输出） |
| `--argv "busybox,sh,-c,echo hi"` | stdout `hi\n`，rc 0 |
| `--argv "busybox,df,-h"` | 见 §12.2（guest 侧全通，卡在宿主的 fixture 表） |

产物尺寸（同一份静态 busybox）：

| 形状 | 原始 | `gzip -9` |
| --- | --- | --- |
| 直出后端 + `--soft-mmu` | 43 040 512 B | 3 508 350 B |
| 直出后端，1:1（不带 `--soft-mmu`） | 39 748 425 B | — |
| IR + clang 出厂产物（`web/x64-alpine/build/busybox-sh-uya.wasm`） | 11 346 777 B | 1 831 681 B |

- 直出后端**不优化**：一条 x86 指令就展开成若干 wasm 操作加溢出/重载，
  所以原始体积是 clang `-Oz` 管线的 3.8 倍、gzip 后 1.9 倍。这是 D1 起就写在
  `src/x64/wasm/module.c6` 头注释里的取舍，不是回归。
- 1:1 形状对这份 guest **不可用**：启动栈在 guest `0x7fffff010000`，32 位线性
  内存里放不下，跑 `echo hello` 就直接
  `x64lang: bad guest address 0xfffffff8 width 4`。`--soft-mmu`（D5 的窗口表）
  对静态 busybox 也是必需的，不是可选项。
- `unsupported_insns=0`：整份静态 busybox 里没有一条超出直出后端的指令，所以
  这一轮没有 `lift-opcode-gaps` 那类补丁的位置。

### 12.2 `df -h`：guest 侧全通，宿主侧是 fixture

`tests/direct_host.mjs` 是**最小宿主**（它自己的头注释就这么写）：只有一张
fixture 的系统调用表，没有文件系统模型。`df -h` 依次要 `open(2)`、`read(3)`、
`stat(4)`、`statfs(137)`，于是：

```
$ node tests/direct_host.mjs /tmp/dynrt/bb-df.wasm --expect-exit 0
FAIL: /tmp/dynrt/bb-df.wasm: the guest could not run: unsupported syscall 2
```

在 `/tmp` 里给同一个模块补一个**一次性**的 fixture 根（`/proc/mounts` 三行 +
`stat`/`statfs` 固定值，只存在于 `/tmp/dynrt/host-fixture.mjs`，不进仓库）之后：

```
Filesystem                Size      Used Available Use% Mounted on
/dev/root                 4.0G      1.0G      3.0G  25% /
proc                      4.0G      1.0G      3.0G  25% /proc
tmpfs                     4.0G      1.0G      3.0G  25% /dev
```

即：`df` 的 guest 代码路径（读 mounts、逐个 statfs、按 `-h` 换算）全部走通，
缺的是宿主提供的根文件系统。要和 Docker 对齐 `df -h`，需要的是**页面/宿主**
（`web/x64-alpine` 那一层）而不是 lifter。

顺带暴露了一个**真实的直出后端缺口**，已落补丁
`tools/x64lang/patches/direct-statfs-ptr.patch`：`src/x64/wasm/module.c6` 的
`WM_SYS_PTR` 少 `statfs`/`fstatfs` 三行，于是 `statfs` 的路径和
`struct statfs` 缓冲区被当作线性偏移**直接交给宿主**（IR 路径的
`sys_statfs` 是翻译过的）。这不是 trap 而是**错误答案**——按 ABI 严格写的宿主
会在写结构体时越界（实测 `"offset" is outside of buffer bounds`）。补上
`{137,1,0}` / `{137,2,0}` / `{138,2,0}` 之后同一个 `df` 模块在严格宿主上 exit 0。

### 12.3 动态镜像：直出后端还差 D3（program model）

> **D3 S1–S3 已关闭本节记录的缺口**：直出后端现在能发射多模块程序，`tools/x64-docker-guest.mjs`
> 也在 `--backend=direct` 显式给出时走它（§12.6 是本轮实测）。下面保留的是 S1 当时的实测，
> 作为"为什么曾经拒绝"的记录；其中的 `d3: multi-module emission not implemented` /
> `--lib/--lib-path belong to the IR path` 两行现在都不会再出现。

```sh
# S1 之后（tools/x64lang/patches/d3-s1-libs.patch）
$ PATH=/usr/bin:/bin x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
      --soft-mmu -o /tmp/dynrt/bbdyn-direct.wasm --stats
x64lang: stats backend=direct modules=2 relocs=1540
x64lang: d3: multi-module emission not implemented (needs the guest-addr resolver)
# rc=1，不写半成品

# S1 之前，同一条命令直接死在 flag 上（历史记录）
$ PATH=/usr/bin:/bin x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
      --soft-mmu -o /tmp/dynrt/bbdyn-direct.wasm
x64lang: --lib/--lib-path belong to the IR path's program model (D3)

$ PATH=/usr/bin:/bin x64lang /tmp/dyn/busybox --module --rtld \
      --soft-mmu -o /tmp/dynrt/bbdyn-direct.wasm
x64lang: --module/--rtld/--table-base describe IR loader metadata (D3)

# 不给 --lib、让链接器自己解析 DT_NEEDED（今天仍然缺 DSO 定义）
$ PATH=/usr/bin:/bin x64lang /tmp/dyn/busybox --soft-mmu -o /tmp/dynrt/bbdyn-direct.wasm
x64lang: /tmp/dyn/busybox: busybox: relocation at 0x00000000000c5418
         (R_X86_64_JUMP_SLOT) needs symbol '__libc_start_main', which no module defines
```

也就是说直出后端今天只吃**单模块静态程序**。S1 之后 `--lib`/`--lib-path` 已被接受、
能给出真实的多模块/重定位计数（`modules=2 relocs=1540`，与 IR 链共用同一套
`lf_count_rows`），但随后按名拒绝**发射**；`--module`/`--rtld`/`--table-base`/
`--program-module` 仍在 `src/main.c6::run_direct()`（`src/main.c6:1402`–`1412`）
被按名字拒绝，`--cache-dir` 同理。这些就是 lifter 自己命名的 D3 阶段。

| D3 需要的东西 | 现状 |
| --- | --- |
| 链接器基址/全局作用域/`DT_NEEDED` 解析 | **已存在**，`src/x64/link/deps.c6:263/324/398`、`src/x64/link/tls.c6:63`；直出分支已经在调 `link_assign_bases`/`link_build_scope`（`src/main.c6:1619`–`1626`），只是**从不 `load_libs`/`link_resolve_needed`** |
| 多模块函数/块计划 | **已存在**：`lift_plan`（`src/x64/lift/dispatch.c6:959`）本来就按模块拼接函数表，注释就写着"a program is one module until D3 brings DSOs in"（`:1020`）；`PlanFunc.mod` 也已经带了模块号 |
| 单 ELF 假设 | **缺**：`WImage` 是 `{Elf *e}`（`src/x64/wasm/module.c6:299`），`wm_layout(Elf*)`（`:341`）、`wm_exec_section_at(Elf*)`（`:425`）、`wm_bytes`（`:440`）、`wm_data_image(Elf*)`（`:1327`）全部按一份 ELF 取字节 → 需要一个 guest 地址 → 模块的解析器（可以照抄 IR 路径 `src/x64/lift.c6:309` 的 `@x64_mod_<i>` 窗口划分） |
| 重定位/`R_X86_64_*` 引擎 | **完全没有**（`src/x64/wasm/*.c6` 里只有注释提到 reloc）：静态 ET_EXEC 不需要它，但每个 DSO 的 `RELATIVE`/`GLOB_DAT`/`JUMP_SLOT` 必须在 lift 期或运行期落到数据镜像上。IR 路径有 `lf_collect_rows`/`@x64_apply_relocs`，也正好是我那三个 IR 补丁挂的位置 |
| 跨模块 `call_indirect` / 共享表窗口 | **缺**：直出模块是自包含的（一个 memory、自己的函数索引空间，`wm_fn_index`/`wm_fn_slot` 在 `:564`/`:580`），没有 `--rtld` 那种把本模块 dispatch 表发布到共享 `WebAssembly.Table` 的形状（IR 路径见 `src/x64/lift/dispatch.c6:27`–`49` 的 `@x64_rtld_slot_*`） |
| loader 元数据块 / import 行 | **缺**：直出模块只导出 `memory`/`_start`/`__w_win_table` 和两个全局，没有任何模块登记信息（IR 路径 `src/x64/lift.c6:539`–`574`） |
| 窗口表 | **可复用**：`W_WIN_MAX_ROWS = 70` 行 = 64 个模块 + 5 个进程行 + 1 个 scratch（`src/x64/wasm/module.c6`，与 `src/x64/wasm/lower.c6` 的 `WX_MAX_ROWS` 同一公式，运行时由 `wl_max_rows()` 对表；S6b 之前是 16 行 / 每模块 ≤16 MiB），动态程序今天也只要 7 行（§12.1 的 `windows=7`） |

粗略量级：不是"接线"，是**一个新阶段**——地址→模块解析、多模块数据镜像、
重定位引擎、跨模块调用与元数据块，估计 1 500–2 500 行 c6（集中在
`src/x64/wasm/module.c6` 与 `lower.c6`）外加宿主侧 loader，按本仓库的节奏
2–4 周。所以动态镜像今天继续走 IR 路径，直出后端先吃静态镜像。

### 12.4 §7 那四个 IR 补丁在 D3 里的命运

| 补丁 | 迁移判定 |
| --- | --- |
| `dyn-fnpointer-seed` | **不用移植**：它改的是 `src/x64/lift/discover.c6` + `plt.c6` 的 discovery，而 `lift_plan` 走的正是同一个 discovery，所以直出后端自动共享；但它只对 `ET_DYN` + 带重定位的模块生效，静态 busybox 两条都不满足，本轮看不到它的效果（`plan=3932 / reachable=3916` 里没有它）。 |
| `tls-tcb` | **一半迁移**：`src/x64/link/tls.c6` 那半（没有 `PT_TLS` 也发布 TCB-only 布局）与后端无关，直出模块的 `tls` 窗口行就是 `x64.link.TLS_BASE`；`wasm/x64_runtime.c` 那半（`x64_tls_setup` 写 `%fs:0` 自指）是 IR 运行时专属；直出模块的 `arch_prctl` 由模块自己的全局 `fs_base`/`gs_base` 回答（`src/x64/wasm/module.c6:702`–`734`），所以 D3 要补的是「谁往 TCB 里写 `%fs:0`」这一行，不是 `arch_prctl` 本身。 |
| `loader-seed-musl-dso-list` | **IR-only**：它把一行 seed 塞进 `lf_collect_rows` 的重定位表，而直出后端没有重定位表；D3 建起来之后同样的"一行数据字"要落在新的重定位/loader 数据路径上。 |
| `native-argv0` | **IR-only**：改的是 `__x64_host_arg`；直出后端用 lift 期的 `--argv`（`wm_set_proc`/`wm_initial_stack`，`src/x64/wasm/module.c6:1178`/`1212`），不需要它。 |

### 12.5 宿主侧契约（D3 S1–S4 实测，2026-12-07）

§12.3 记的是 S1 的状态；S3 之后动态对已经能发射（`fixmain` + `libdso.so` → 6,655 B，
`modules=2 relocs=3 copies=0 plts=1`），宿主侧需要跟上的只有三条：

- **`stats backend=direct` 有两行**：先是指令/函数计数行（`funcs=… unsupported_insns=0`），
  后是程序计划行（`modules=… relocs=… copies=… plts=…`）。`tools/x64-docker-guest.mjs`
  的 `directStatsLine()` 取后者——`String.match` 的首次匹配会静默丢掉 `modules=`/`relocs=`。
- **`d3:` 是一个独立失败类**：S4 构建里只剩一条
  `x64lang: d3: a multi-module program needs --soft-mmu: …`；`classifyX64langFailure()`
  把它归成 `d3`，hint 明确"不是 guest 的缺陷"，不再落进 `unknown`。
- **多模块窗口表**：`__w_win_table` 仍是 7 行——scratch、**每个模块一行 kind=1 镜像行**、
  brk、RAM、mmap、stack（S3 fixture 的两个镜像行是 `0x10000000`/`0x5000` 与
  `0x11000000`/`0x4000`）。页面适配层按行遍历、不假设模块数：同一份 fixture 走
  `createRuntime()` 得到 stdout `42\n`、exit 7；静态直出 busybox（43,040,452 B，
  sha256 `94dce234…`）跑 `busybox --list` 退出 0（404 个 applet），`df -h` 也走完，
  `ps`/`free`/`ifconfig` 停在 guest 内 `0x4d8547` 的 reason-4（未知控制流目标：
  `call *0x30(%rdi)` 这类数据表里的函数指针），属发射/发现缺口，不是宿主契约。

## 12.6 宿主侧：`--backend=direct` 的动态镜像（2026-12 实测）

§12.3 的拒绝是 S1 时代的事，S1–S3 之后直出后端已经能做多模块程序，本轮把
`tools/x64-docker-guest.mjs` 的动态路径接上去：**显式** `--backend=direct` 时不再报
`EBACKEND`，而是用直出后端发射整个程序。默认（未给 `--backend`）仍走 §5 的 IR 模块
路线——默认后端的行为不静默改变，这是本工具一贯的"flag 才切"的约定。

### 12.6.1 命令行（工具日志原样）

```
x64lang <entry.elf> --lib <dso1.elf> [--lib <dso2.elf> ...] \
        --backend=direct --soft-mmu --lift-all --argv a,b,c --stats \
        -o <work>/guest.direct.wasm
```

- `<entry.elf>` / `<dsoN.elf>` 都是工具按内容 sha 归档的 `fix-start-sym` 稳定输入
  （`elf/<fixer>/<sha16>/guest.fixed.elf`），与 IR 路线同一套路径，所以同一镜像重建时
  直出与 IR 共用 lift 输入。
- `--lib` 的顺序就是计划的顺序（`[0] exe`，`[1..] interp+needed…`）；`--argv` 是
  docker 镜像的 Entrypoint+Cmd（无 config 时是入口 basename）；`--soft-mmu` 是
  多模块的硬要求（模块 1 在 `MODULE_BASE 0x10000000`，1:1 形状覆盖不到）。
- 直出后端**不能**把 DSO 单独发射成产物（`the direct backend lowers ET_EXEC images
  only`），`--module`/`--rtld`/`--table-base`/`--program-module` 也仍是 IR 的 loader
  元数据（`src/main.c6::run_direct()` 按名拒绝）。所以一次 lift 就是一张自包含镜像，
  镜像里已经按 `link_assign_bases` 的基址装好每个模块的代码/数据，并在入口前应用
  relocs/copies/PLT（stats 第二行）。**动态路径需要的东西没有一项还留在 IR-only**：
  缺的只是"一个模块一个产物"这种形状，而直出镜像本来就不需要它。

### 12.6.2 失败面：计划拒绝 vs lift 拒绝

- 计划拒绝（缺 NEEDED / >16 模块 / glibc）仍然在 spawn 之前：`EDYNAMICPLAN`，stub 日志为空
  （`tools/x64-docker-guest-dynamic.test.mjs` 的三个拒绝用例继续断言这一点）。
- lift 拒绝是**lift 侧诊断**：lifter 的 stderr 原样写出，错误码 `ELIFTMODULE`，消息尾部
  带它的最后几行，hint 列出这一次 lift 覆盖的全部模块。对本轮真实镜像（alpine:3.22
  `/bin/busybox` + 未中和的 libc，libc sha `6600020a…`）：

  ```
  x64-docker-guest: the direct program image for /bin/busybox failed to lift (exit 1):
  x64lang: stats backend=direct modules=2 relocs=1540 copies=7 plts=7
  /tmp/c6os-x64-docker-guest/elf/e435053a/6dcd5f0190e8f4b0/guest.fixed.elf:
           0x0000000011054280 [d9 fc] x87 unsupported by the direct backend
  ```

  也就是 §0/S4c 记的 `frndint`（x87 `d9 fc`）——B3 之后的下一个缺口，与本工具无关，
  旧的 `EBACKEND` / "module rows are IR-only" 彻底消失。

### 12.6.3 产物：`/2` 容器 + 模块行

把镜像自带 libc 的 24 个 `d9 f0..ff` 站点全部改成 `87 c0`（sha256
`d30843e067851f82c2a60981764b05ebf2c227f02dead0409b4fe23ecd54662f`）后，直出能发完全程序。
rootfs 只放 `/bin/busybox` + `/lib/libc.musl-x86_64.so.1` + `ld-musl` 符号链接：

```
node tools/x64-docker-guest.mjs --rootfs /tmp/dgroot --exe /bin/busybox \
     --backend direct -o /tmp/dgx/main.wasm --firmware /tmp/dgx/dgroot.c6img.gz
```

| 事实 | 值 |
| --- | --- |
| 计划 | 2/16 模块：`[0] exe /bin/busybox`（789.8 KiB）、`[1] interp+needed /lib/libc.musl-x86_64.so.1`（646.6 KiB，`also=/lib/ld-musl-x86_64.so.1`） |
| 直出 stats | `stats backend=direct funcs=... unsupported_insns=0`、`windows=8`、`stats backend=direct modules=2 relocs=1540 copies=7 plts=7` |
| 主产物（`/tmp/ch17` 构建） | `/tmp/dg-out`，10,165,452 B，sha256 `6de92214…5d02fc`，lift 1.9 s |
| 容器 | `/tmp/dg-fw.c6img.gz`，2,367,055 B（`c6os-x64-alpine-image/2`，6 entries，**1 module row**） |
| `modules[]` | **1 行**：`/bin/busybox`（kind `image`，10,165,452 B，offset 0，`carries=["/bin/busybox","/lib/c6os/libc.musl-x86_64.so.1.c6wasm"]`） |

**为什么是 1 行，而不是"每模块一行"**：直出后端的一次 lift 只写**一张自包含 wasm**——
重定位、copies、PLT 都在 lift 期应用完了，镜像里已经装着两个模块（`--stats` 的
`modules=2 relocs=1540 copies=7 plts=7`），没有第二个 blob。适配器的语义也不接受"把同一张
镜像再发一行"：`_installedProgramFor()` 只把 `kind: image|program` 的行当作整张 guest 实例化，
而 `__x64_host_load_module()` 把 `kind: dso` 的行当作共享对象、用**调用者的** memory/table
实例化——这张程序镜像并不 import 调用者的 memory/table。给 DSO 再发一行，等于让适配器把整程序
当 DSO 装入，那不是描述产物，是伪造。直出后端今天也发不出独立 DSO 产物
（`the direct backend lowers ET_EXEC images only`；`--module`/`--rtld`/`--table-base` 仍是
IR loader 元数据），所以**选 (a)**：`modules[]` 长度 1（入口行），行上 `carries` 记录镜像内部
已经含有的计划行；工具的计划块仍列出全部计划行，但只有入口有 `moduleBytes`/`moduleSha256`，
DSO 行是 `moduleBytes: null` + `carriedBy: "/bin/busybox"`。IR 路线不受影响：每模块一个
`.c6wasm`、一行一个模块、offset/size 与改动前逐字节相同。适配器侧因此是诚实的：

```
store /bin/busybox                              -> image 10165452 B
store /lib/c6os/libc.musl-x86_64.so.1.c6wasm    -> ENOTFOUND（没有那块 blob，不伪造）
store libc.musl-x86_64.so.1 (SONAME)            -> ENOTFOUND
```

**启动（同一份字节，两个宿主）**：先跑 lifter 自己的产物，再让同一份字节走页面路径
（`createRuntime` + `ImageFs` + `/2` 解析，kernel `web/x64-alpine/c6os/build/wasm-load/c6os.wasm`）：

```
$ node /tmp/s5a/base/tests/direct_host.mjs /tmp/dg-out --expect-exit 0
x64lang: bad guest address 0x0000000000000000 width 8
FAIL: /tmp/dg-out: exit code 134, want 0

$ node /tmp/dgx/boot3.mjs /tmp/dg-out /tmp/dg-fw.c6img.gz --list
[log] [x4d] direct process image: pid=1 argc=2 envc=2 block=232B
[log] [x4d] direct module: 8 window row(s), brk=yes, mmap=yes
[log] [x4d] x64lang: bad guest address 0x0 width 0x8 -> exit 134
exitCode 134
```

两个宿主停在**同一道墙**：同一个 0 地址、宽度 8 的 guest 读；差别只在打印格式
（`direct_host` 16 位十六进制、适配器 `0x0`/`0x8` 并加 `[x4d] … -> exit 134`），
没有 fd/console/module-store 造成的差异。按 `docs/x64lang-s5-tcb-argv-plan.md`
§4.2/§4.3，这道 `bad guest address 0x0 width 8` 是 S5a 之后的 **G2**（loader 域的
pending-initialiser 表 `libc+0xa4f08`，S5c 的种子行），**不是** S5a 的 `%fs:0` TCB——
S5a 之前就把 `%fs:0` 推过去了，本文上一版把它记成 `%fs:0` 是错的。

**页面侧（两种容器都接受）**：`web/x64-alpine/web/worker.js` 的上传/缓存启动路径用
`parseFirmwareContainerAny()` 同时接受 `c6os-x64-alpine-image/1` 和 `/2`。
`/2` 在 `/1`（同样的 magic、manifest JSON 框架、entries/blob）之后多出一段
modules blob 和一张 `modules[]` 表；`ImageFs`（`web/x64-alpine/web/vfs.mjs`）对两种
manifest 建出**同一张** entries/blob 表（`entries`、`blobBytes` 逐字节相同），
`/2` 多出来的 `modules[]` 只经 `createModuleStore({ manifest })` 交给适配器，成为
`__x64_host_load_module` 按 path/soname 解析的 installed-module store；`/1` 的
manifest、blob、meta 与之前完全一致（不传 `modules`）。本轮启动直接用**原始的 `/2`
容器**走页面 fs 路径（上面 `boot3.mjs`），没有再借 `/1` 视图。
`web/x64-alpine/tests/check-vfs-fd-node.mjs` 的 F 段钉住：`/1`/`/2` 建出同一张表、
`modules[]` 行按 path 与 soname 可解析、缺 blob 是 typed `ENOBYTES`、坏 magic/
长度/窗口在校验阶段被拒。

### 12.6.4 §5 四命令门（`tools/x64lang/s5-four-commands.mjs`）

对**原始 `/2` 容器**跑 `--guest /tmp/dg-out --firmware /tmp/dg-fw.c6img.gz`
（该门已改成 `parseFirmwareContainerAny()`，并把 `modules[]` 交给 module store）：

```
  modules     1 row(s) -> adapter module store 1 entry(ies), 10165452 B of .c6wasm [/bin/busybox]
native leg — alpine:3.22 sha256:0d7a267c3bfe
  1 ls /            PASS   2 cat /etc/os-release PASS   3 uname -a PASS   4 busybox --list PASS
§5 verdicts
  1..4  FAIL  rootfs precondition unmet (§5.3.3)
s5-four-commands: 4 cases — native 4/4 PASS; wasm 0/4 PASS, 4 FAIL, 0 BLOCKED
```

红的原因是 rootfs 前置条件（这是只放 busybox+libc 的探针 rootfs，不是完整 alpine 镜像；
`/bin/busybox` 的 sha 与 native 一致），不是 guest 本身：§5.3.3 要求 guest rootfs 与
提交的 `web/x64-alpine/image/` 是同一棵树。输出是一条诊断，没有崩溃；同时它证明
一行 `modules[]` 能被这条门装进 module store。

### 12.6.5 两条旧路逐字节不变

| 路径 | 改前（HEAD `e49c70cd` 的 `tools/x64-docker-guest.mjs`，文件 sha256 `a2611804…`） | 改后（本轮，文件 sha256 `c3ed3432…`） |
| --- | --- | --- |
| 静态直出 `--elf /tmp/bb/busybox --backend direct --argv busybox,--list`（`/tmp/ch15` 与 `/tmp/ch17` 两种 lifter 各跑一遍） | 42,278,584 B，sha256 `fbfab3c2cb7cc0ae05ba5744ddf04dadb2d02a0436a57e7093776fa20b7fc6c2` | **同一文件**（`cmp` 逐字节相同；ch15、ch17 下都是这个 sha） |
| 静态 IR `--elf /tmp/dgx/tiny --backend ir`（`/tmp/ch15`） | 13,758,107 B，sha256 `1b120aa3c2332831bd8ad512df17124a049fa373d7855b89b7f6169bbc69bf54` | **同一 sha256** |

静态直出的 argv 仍然是 `[elf, --backend=direct, --soft-mmu, --lift-all, (-o,out,--stats)]`
（`x64langDirectArgs()` 只在 `libs` 非空时插入 `--lib`），IR 分支的源码本轮没有改。

### 12.6.6 测试

- `node tools/x64-docker-guest.args.test.mjs` → **PASS 82 checks**（新增：direct argv 的
  `--lib` 顺序、`directArgvFor()` 的三级回退）。
- `node tools/x64-docker-guest-dynamic.test.mjs` → **PASS 130 checks**（6a–6d：一次直出
  lift、无 clang、**一行** `modules[]` + `carries`、入口可被 `createModuleStore()`/
  `resolveInstalledModule()` 解析且 DSO 请求是 `ENOTFOUND`（没有伪 blob）、lift 拒绝是
  `ELIFTMODULE` 且不留产物）。
- `node tools/x64-docker-guest-ref.test.mjs` → PASS 44 checks。
- `node tools/ci/run-node-suites.mjs --only guest-args` → PASS 1/1；
  `--only dynamic-resolver` → PASS 1/1；
  `--only default-image` → PASS 1/1（§12.7 的 `check-default-image-node.mjs`，49 checks）。
- `node tools/x64-docker-guest.test.mjs`（e2e，需要 docker + 静态未 strip 的 BusyBox）：
  1 passed（动态 2 模块计划）、1 skipped（缺静态未 strip fixture）、1 failed
  （stripped 镜像 + `--gzip`：`ELINK --gzip requested but build-guest-fast.sh wrote no
  guest.wasm.gz`）。**这条 failure 在改动前的 HEAD 工具上逐字相同**（同一镜像、同一
  `--gzip`），是既有的静态直出 + `--gzip` 组合缺口，不在本轮修改范围。

### 12.7 页面默认镜像：`alpine:3.22` 整镜像的 `/2` 容器（本轮，已上线）

§12.6 的探针 rootfs 只放 `/bin/busybox` + libc，且停在 G2（`bad guest address 0x0 width 8`）。
本轮把同一条直出链路用在 **docker 镜像自己的完整 rootfs** 上（当前补丁链 `/tmp/ch27/build/x64lang`），
产物成为发布页的**默认镜像**：默认启动不再下载 `image/manifest.json` + `image/image.bin`
再加 `build/busybox-sh-uya.wasm`，而是只下载这一个 `/2` 容器，guest 就是镜像自带的
`/bin/busybox`（libc 已并进同一张 wasm 模块）。

```
node tools/x64-docker-guest.mjs alpine:3.22 --backend=direct \
     --x64lang /tmp/ch27/build/x64lang \
     --out /tmp/def2/guest.wasm --firmware /tmp/def2/image.c6img.gz
# 7.9 s，本地镜像 sha256:0d7a267c3bfefc3eb7d837aa9d4048cb740ab05f0424dc87d747c66fdd66f4f9（未 pull）
```

| 事实 | 值 |
| --- | --- |
| 容器 | `web/x64-alpine/image/image.c6img.gz`，8,983,878 B gz（sha256 `2511ecfc…89efc1`），49,938,795 B 展开（sha256 `daefde31…c8329`） |
| 格式 / 来源 | `c6os-x64-alpine-image/2`，`manifest.source = "alpine:3.22"`（记的是镜像引用，不是构建机的 `/tmp` 路径） |
| rootfs | 526 entries（91 文件 + 335 符号链接），`blobBytes = 16,504,781` |
| `modules[]` | **1 行**：`/bin/busybox`（kind `image`），33,377,673 B，sha256 `1927207c…be8abd`，`elfSha256` `6dcd5f01…1302`（就是镜像自带 ELF 的 sha256），`needed=["libc.musl-x86_64.so.1"]`，`carries=["/bin/busybox","/lib/c6os/libc.musl-x86_64.so.1.c6wasm"]`，`tableBase=4096` |

**为什么这次能启动**：§12.6.3 的 0 地址墙是 ch17 那一代 lifter + 探针 rootfs 上的现象。
用 `--firmware` 把**整镜像**交给当前链路后，同一行 `modules[]` 的入口模块在两个宿主上都能跑
（lifter 产物直跑、以及页面路径 `ImageFs` + `createRuntime({ modules })`）：

| 命令（页面路径，无上传） | 结果 |
| --- | --- |
| `/bin/busybox --list` | exit 0，2,031 B，sha256 `7a85e4b7…7073`，与 `docker run --rm --entrypoint /bin/busybox alpine:3.22 --list` **逐字节相同**（304 个 applet，不是 48） |
| `/bin/busybox echo hello` | exit 0，stdout `hello\n`（sha256 `5891b5b2…be03`） |
| `df -h` / `du -h` / `ls -h` / `id -u` | 全 rc 0，human-readable 输出 / `0`——§12.2 里「`-h` 被 `getopt32` 拒」的现象属于 48-applet 的 `/1` guest，镜像自带的 busybox 没有这个 `.config` 缺口 |

**页面侧接线（一个 loader、一个 parser，没加第二条下载路径）**：

- `index.html` 的 PAGE 配置新增 `firmwareUrl: './image/image.c6img.gz'`；`page.js` 把它算成
  `DEFAULT_FIRMWARE` 并放进 `startMessage.firmwareUrl` / `firmwareName` / `imageSource`，
  同时发 `guestFromFirmware: !guestOverridden`（有 `?guest=` 或本标签页选过 guest 时为 `false`）；
- `worker.js` 用**已有的** `fetchAsset('firmware')` 下载它（带字节计数、重试、`?fail=firmware`
  和加载覆盖层的 `firmware` 阶段），解析走同一个 `parseFirmwareStart()` /
  `parseFirmwareContainerAny()`；`firmware.modules` 现在**两种来源都有**（默认 URL 和
  `imageFirmwareBytes` 上传），不再只有上传路径带模块表；
- `web/image-firmware.mjs` 新增 `firmwareGuestModule(parsed)`：从 `kind === 'image'` 的行取
  `{path,bytes,sha256,elfSha256,needed,carries,tableBase}`，`/1` 返回 `null`。`worker.js` 在
  `guestFromFirmware` 为真时**跳过 guest 的下载**，直接把这块模块当 `guestWasm`，同一容器的
  `modules` 表照旧 `createRuntime({ modules })` → `__x64_host_load_module`；
- 优先级不变（`chooseBootSource()`）：`?guest=`/`?firmware=` > 本标签页上传/OPFS 缓存 >
  内置默认容器；`/1` 容器没有模块表，这类启动仍然去取 `build/busybox-sh-uya.wasm`（旧路径未被删）。

**传输量**：默认启动的「镜像 + guest」从 19,715,934 B（guest 11,346,777 + blob 8,297,278 +
manifest 71,879）降到 **8,983,878 B**，少 ~10.73 MB，请求数从 3 个降为 1 个；
`build/uya-agent-tui.wasm.gz` 仍是 15,769,072 B / sha256 `413d1823…38762`，**没有重编、没有变**，
仍然只由用户敲 `uya-agent` 时加载。

**测试**：`web/x64-alpine/tests/check-default-image-node.mjs`（含 git 行护栏，注册为
`tools/ci/run-node-suites.mjs --only default-image`）：容器事实（格式/来源/entries/模块行/
`elfSha256`/模块 sha）、默认路径真启动（上面两行命令）、坏容器被 typed 码拒（`EBADMAGIC`/
`EBADBLOBLEN`/`EBADTYPE`）、`/1` 容器 `firmwareGuestModule() === null`、优先级三条、
以及 `index.html`/`worker.js`/`build-x64-alpine.mjs`/`pages.yml` 的接线。部署侧
`tools/wasm-browser/build-x64-alpine.mjs` 会展开并解析这个容器（格式必须是 `/2`、`source`
非空且不是本地路径、入口行存在、wasm magic、`GZIP_ASSETS` 的展开 sha 对得上），
`GZIP_ASSETS` 钉住 417,035,917 B / `8fcc6e65…`（十行容器，含 `/sbin/apk`、`/usr/bin/wl-demo`、
`/usr/bin/wl-input-demo` 与 `/usr/bin/git` 行）。§12.6.6 列出的那些测试仍然全绿。
