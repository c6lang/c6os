# 直出后端 S5（动态程序的 TCB 与启动链）施工计划

**目标**：让直出 wasm32 后端（`--backend=direct`）能启动**镜像自己的动态
busybox**——`%fs:0` 的 TCB 自指针、`_start → __libc_start_main → init/fini →
main` 的启动链、argv/envp/auxv 的落位、以及 loader 在 `_start` 之前必须写好的
那几个字——跑通 `docs/x64lang-direct-d3-plan.md` §8.3 记下的 D3 剩余形态。S5 的
交付不是"四条命令全绿"，是"每一片把当前的墙往前推一格，且静态产物逐字节不变"。

**为什么现在做**：S1–S4a + D5-s0 之后动态对已经能进直出后端（`modules=2
relocs=1540 copies=7 plts=7`），但卡在两处：x87 的 9 个站点（S4b）和**本文的
TCB/启动链**。x87 一旦关掉，第一个运行期失败就是 `%fs:0`——直出模块里既没有
TLS 行，也没有人写自指针。

## 结论先行

- 今天的字面墙**不是** TCB：动态对被 x87 `fpatan` 拒在 `0x00000000110541e7
  [d9 f3]`（exit 1、无产物），那是 S4b 剩的 9 个站点。
- 把 libc 的 24 个 x87 站点全换成 `87 c0` 后，直出能发射能跑（9,923,276 B、
  `windows=7 mem_pages=473`），第一步死在 `%fs:0`：
  `bad guest address 0x0000000000000000 width 8`（libc+0x41523 的
  `mov %fs:0x0,%rax`）。
- 直出模块里 `arch_prctl` 只从 `WG_FS_BASE` 取值、`WG_FS_BASE` 初值 0；
  补一条 wrapper prologue 的 `i64.store(tls_host, TP)` + `global.set` 后墙移到
  `guest trap at 0x000000001104142b reason 4`（`__cstart` 只被 `lea`+`jmp *`
  命名，可达性看不见）。
- 再补可达性（RIP-relative 的 `disp` 是增量不是绝对地址）和 loader 种子
  （`libc+0xa4f08 ← libc+0xa4800`）后墙移到 `0x00000000100071ba`（busybox 的
  指针表间接调用）；把动态镜像的 RELATIVE/RELR addend 也喂给发现期，后墙又移到
  栈行 host 尾部附近（`bad guest address 0x1e8dd18` / `0x1e8dde8`，随 argv 变）
  ——**这一条本轮没有定位**（§6）。
- 所以 S5 是 5 个可独立落地的切片（S5a–S5e），不是一处补丁；四条验收命令要在
  S5d 之后再追一层，`--argv` 的运行时改写通道已经存在（`web/x64-alpine/web/
  adapter.mjs` 的 `directProcessImage`），S5 不改烘焙模型。

## 0. 现状锚点（lifter `main` `51efc9f` + S1–S4a + D5-s0）

| 事项 | 实测 |
|---|---|
| 构建 | `C6C=/home/winger/.local/bin/c6c PATH=/usr/bin:/bin sh build.sh` → `built build/x64lang`，**1.3 s**，零 clang |
| 镜像对 | `/tmp/dynroot/bin/busybox` **808,712 B** sha256 `6dcd5f0190e8f4b055c2823b3d97660704b97d70c60cd3d3cf9805922fde1302`；`/tmp/dynroot/lib/libc.musl-x86_64.so.1` **662,120 B** sha256 `6600020aec4ea506e4310a4f48ce8a998e85885d90863bade0e7344dcb067552`（`sha256sum <two paths>`） |
| 两 ELF 的类型 | busybox 是 **ET_DYN (PIE)**、`PT_INTERP=/lib/ld-musl-x86_64.so.1`；libc 也是 ET_DYN（`readelf -hW` / `readelf -lW`）。所以两块镜像都靠**重定位**填指针槽，不是烧死的绝对地址 |
| 今天的字面拒绝 | 命令 C2 → `stats backend=direct modules=2 relocs=1540 copies=7 plts=7`，然后 `/tmp/dynroot/bin/busybox: 0x00000000110541e7 [d9 f3] x87 unsupported by the direct backend`，**exit 1，不写产物** |
| x87 账 | 全 libc **24 个站点 / 17 个 body**（`docs/x64lang-direct-d3-plan.md` §8.4）：`f2xm1` 4、`fyl2x` 4、`fpatan` 4、`fyl2xp1` 1 是超越函数；S4a 只关了 `f2xm1`，今天拒的是 `0x541e7`（`d9 f3` = `fpatan`，4 个 `fpatan` 站点之一，按发射顺序轮到的第一个） |
| 中和探针 | `/tmp/s5probe/libc.musl-x86_64.so.1`：把 **24 个** `d9 f0..ff` 站点逐字节换成 `87 c0`（`xchg %eax,%eax`，不碰 x87、不碰栈），其余字节不动 → **662,120 B** sha256 `d30843e067851f82c2a60981764b05ebf2c227f02dead0409b4fe23ecd54662f`；同样命令 `--survey` → `refused=0`，`busybox plan=78 refused=0`、`libc plan=1838 refused=0`（C3） |
| 中和后的直出 | 命令 C4 → `coverage=83 opcodes`、`soft_mmu=1 windows=7 mem_pages=473 mem_bytes=30998528`、`modules=2 relocs=1540 copies=7 plts=7`、**9,923,276 B** |
| 中和后的运行 | `node tests/direct_host.mjs /tmp/s5-base-x87off.wasm --expect-exit 0` → `x64lang: bad guest address 0x0000000000000000 width 8`，**exit 134** |
| IR 链的同一堵墙 | `tools/x64lang/patches/tls-tcb.patch` 头注释：同一 image、`pc 0x000000001104151c`（`__init_ssp` 的 `%fs:0`）——IR 侧已用 `x64_tls_setup` 关掉，直出侧还没有对偶 |
| `%fs:` 总量 | libc **90** 次（89×`%fs:0x0` + 1×`%fs:0x8`）；busybox **1521** 次，**全部** `%fs:0x28`（命令 C5）。busybox 自己不碰 TCB 自指针，只有 canary；启动链上所有段基址访问都在 libc |
| 窗口行 | 动态对今天 **7 行**（scratch + 2 image + stack/heap/mmap/rt）；加 TLS 行后 **8 行**、`mem_pages=489`、`mem_bytes=32047104`（+1 MiB）。`W_WIN_MAX_ROWS=16`、`W_WIN_MAX=16`，都还有余量 |
| 直出的 import | 只有 `linux.syscall`、`env.__x64_bad_addr`、`env.__x64_trap`；没有 `__x64_host_arg*`，所以 host 不能给 guest 递 argv（§4.6） |
| 冻结行 | `stats backend=direct funcs=… blocks=… instructions=… syscalls=… bytes=… structured=… dispatcher=… reachable=… plan=… direct_functions=… direct_insns=… unsupported_insns=…` 被 `tests/run.sh` 用 `$` 锚定（`src/main.c6::print_model_stats` 的注释），S5 不允许改它的字段 |

## 1. TCB 在直出模块里的位置、谁写 `%fs:0`、什么时候

### 1.1 位置

`x64.link` 的静态 TLS 布局是 S5 唯一的地址来源（`src/x64/link.c6:85`–`91`）：
`TLS_BASE=0x20000000`、`TLS_SIZE=1 MiB`、`TLS_TCB_SIZE=256`；TP 在
`TLS_BASE + (各模块 block 的对齐和)`，TCB 是 `[TP, TP+256)`。这两张 ELF
**都没有 `PT_TLS`**（`readelf -lW <elf> | grep -c TLS` 两份都是 **0**），所以
`src/x64/link/tls.c6::link_assign_tls` 在 `if (!lk->tls_any) return 0;`（:121）
就早退了——`tls_used`/`tls_tp` 都是 0，`src/main.c6::direct_soft_windows`（:1352）
的 `if (lk != 0 && lk->tls_any)` 因此**永远不加 TLS 行**，直出模块的 `%fs:`
访问无处可落。

S5a 之后：TLS 行是窗口表的第 8 行（kind 2 = `W_WIN_KIND_RAM`，栈/rt/TLS 共用），
guest base `0x20000000`、size 1 MiB、host 偏移**实测 0x58d000**（8 行布局：
scratch 0x0、heap 0x10000、rt 0x410000、mod0 0x420000、mod1 0x4e7000、TLS
0x58d000、mmap 0x68d000、stack 0x168d000——`tests/direct_host.mjs` 的
`loadWindows()` 读 `__w_win_table` 打印）。TP = `0x20000000`，TCB 就是
host `0x58d000` 起的 256 B；`%fs:0x28`（canary）= host `0x58d028`。

> 与 IR 链的对应：IR 是 `link_assign_tls` 发 `@x64_tls`/`@x64_tls_tp` 数据，
> 再由 `wasm/x64_runtime.c::x64_tls_setup` 写 `*x64_tls = x64_tls_tp` 并设段基址。
> 直出的 TP 是 link 期常量，不需要数据段，只需要一条 store（§1.2）。

### 1.2 谁写、什么时候

**今天没有任何人写。** `arch_prctl` 只在模块自己的 syscall helper 里被回答：
`src/x64/wasm/module.c6::wm_body_syscall_helper`（:975）把
`W_ARCH_SET_FS=0x1002` 的参数写进 `WG_FS_BASE`、`W_ARCH_SET_GS=0x1001` 写进
`WG_GS_BASE`，然后返回 0；`WG_FS_BASE` 的初值是 0（wasm 全局默认），没有任何
代码在 `_start` 之前把它设成 TP。于是 `%fs:0` 的地址 = `0 + 0 = 0`，`__init_ssp`
第一条 `mov %fs:0x0,%rax`（libc+0x41523）就把地址 0 交给 `__w_xlate` → 窗口表里
没有覆盖 0 的行 → `bad guest address 0x0 width 8`。

最小改动是让**发的代码**写这两样东西（不是 lift 期数据，也不是 guest 自己）：

| 写什么 | 在哪 | 形状 |
|---|---|---|
| `[TP] = TP`（musl 的 `td->self`） | `wm_body_wrapper`（module.c6:1512），`w_begin_body` 之后、`wm_body_load_time`（:1438）之前 | `i32.const tls_host; i64.const TLS_BASE; i64.store align=3 offset=0` |
| `WG_FS_BASE = TP` | 同上 | `i64.const TLS_BASE; global.set WG_FS_BASE` |

理由：

- **为什么在发射期而不是运行期**：直出模块只 import 三个符号，host 没有"写 guest
  内存"的约定；TP 是 `link_tls_tp` 给出的 link 期常量，发射期就知道。IR 链也是
  在 guest entry 之前 `x64_tls_setup`。
- **为什么在 `wm_body_load_time` 之前**：S3 的行表只来自 `Plan.reloc_rows`
  （`lf_count_rows`/`lf_collect_rows`），TP 不该变成一行数据重定位；放在 load_time
  之前与 IR 的"先建 TCB 再跑构造函数"顺序一致，也保证 wrapper 自己的
  `unreachable` 之前段基址已经有效。
- **为什么不改 `arch_prctl` 的 helper**：它已经从全局取值，问题只是没人初始化；
  改它就等于让模块自己算 TP，和 link 的布局分家。

### 1.3 `%fs:` 偏移直方图（真实反汇编，命令 C5）

```
objdump -d --no-show-raw-insn <elf> | grep -o '%fs:0x[0-9a-f]*' | sort | uniq -c | sort -rn
```

| ELF | 0x0 | 0x8 | 0x28 | 合计 |
|---|---|---|---|---|
| `libc.musl-x86_64.so.1` | **89** | 1 | 0 | **90** |
| `busybox`（808,712 B） | 0 | 0 | **1521** | **1521** |

- 89 个 `%fs:0x0` 里 **88 条是 `mov %fs:0x0,%rXX`**（`64 4? 8b modrm 25 00 00
  00 00`，REX 48–4f），另 1 条是 `0x4272b` 的 `sub %fs:0x0,%rax`；它紧挨着
  `%fs:0x8`（DTV，`0x42715`），两处都在 `dlsym` 一段——启动链不碰它们。
- 把自指针装进寄存器后，**该寄存器在中间没被改写**的 **73** 个站点，其第一次
  解引用的偏移：`0xa8` 22、`0x30` 20、`0x3c` 5、`0x40` 5、`0x80` 4、`0x8` 3、
  `0xb8` 2、`0x98` 2、`0xc0` 2、`0x78` 2，`0x20`/`0x28`/`0x42`/`0x18`/`0x58`/
  `0x41` 各 1。其中只有 `0xa8`（`td->locale`）和 `0x30`（`td->tid`）
  被 `__init_tp` 证实；`0x3c/0x40/0x41/0x80` 按 musl 的 `struct __pthread` 布局
  应是取消状态/取消标志/`cancelbuf`/`canary`，**本会话没有逐字段验证**。
- **`__init_tp`（libc+0x4132a）是全库唯一一个把 TCB 字段成组写全的地方**，实测
  （`objdump -d --start-address=0x4132a --stop-address=0x413ab`）：

| 指令 | 字段 | 值 |
|---|---|---|
| `mov %rdi,(%rdi)` | 0x00 self | TP |
| `movups %xmm1,0x10(%rbx)` | 0x10/0x18 prev/next | TP, TP |
| `mov 0x639fc(%rip),%rax # a4d90; mov %rax,0x20(%rbx)` | 0x20 sysinfo | `*(libc+0xa4d90)` |
| `mov %eax,0x30(%rbx)` | 0x30 tid | `set_tid_address`（0xda）的返回值 |
| `movl $0x2,0x38(%rbx)` | 0x38 detach_state | 2 |
| `lea 0x88(%rbx),%rax; mov %rax,0x88(%rbx)` | 0x88 robust_list | 自链 |
| `mov %rax,0xa8(%rbx)` | 0xa8 locale | `libc+0xa28b8`（`lea 0x61545(%rip)`） |

- **最小 TCB 与全字段 TCB**：`__init_ssp`（libc+0x414ff → 0x41523/0x4152c）自己
  写 `%fs:0x28`，只要自指针在，canary 就落进 TCB；所以 S5a 的"最小 TCB"=自指针
  + 256 B 零。`0xa8`（locale）是第二个会致命的：`mbsrtowcs`/`btowc`/
  `__ctype_get_mb_cur_max` 会 `mov 0xa8(%rdx),%rdx` 再解引用，locale 为 0 时
  空指针——IR 链的 F1（`df -h`）就是它。S5e 按上表逐条对偶（§4.5）。

## 2. 启动链逐项：谁做、算什么、最小改动

"类型"三选一：**L** = lift 期数据（进镜像的字节/数据段）、**C** = 发出的代码
（每条 guest 指令对应的 wasm）、**G** = guest 自己的代码（只要地址能翻译就行）。

| # | 项 | 今天谁做 | 直出该谁做 | 类型 | 最小改动（文件::函数） |
|---|---|---|---|---|---|
| 1 | `_start`（busybox+0x6ed1） | guest | guest | C | 无（S3 已把 `jmp 0x6020` 的 PLT 槽填成 libc+0x4145d） |
| 2 | 初始栈 `[argc][argv…][NULL][envp…][NULL][auxv…]` | `wm_initial_stack`（module.c6:1599）写进 stack 行的 host 偏移；guest rsp = `mem->stack_top`（= 栈行顶 − `W_STACK_TOP_BIAS`） | 同左 | **L** | 无（S5 只验它，§4.6） |
| 3 | `arch_prctl(SET_FS)` | `wm_body_syscall_helper` 存 `WG_FS_BASE` | 同左 | C | 无（S5a 只负责给它值） |
| 4 | **`%fs:0` 自指针** | **没人** | wrapper prologue | **C** | `module.c6::wm_body_wrapper` + `wm_layout`（§4.1） |
| 5 | `%fs:0x28` canary | guest `__init_ssp` | guest | G | 无（4 落地后自然通） |
| 6 | TCB 其余字段（0xa8 等） | **没人**（`__init_tp` 只在 pthread 创建时跑） | wrapper prologue，lift 期常量 | L+C | `module.c6::wm_body_wrapper`（§4.5） |
| 7 | `__cstart`（libc+0x4142b）的可达性 | `wm_mark_reachable` 看不见 `lea` 命名的函数 | 修 `wm_operand_fn` | C | `module.c6::wm_operand_fn`/`wm_mark_reachable`（§4.2） |
| 8 | init/fini 数组（IR 的 `@x64_init_program`） | IR 在 entry 之前跑；直出**没有** | 不学 IR：让 guest 自己的初始化器遍历（libc+0x6acac）走空列表 | L | `link/seed.c6`（§4.3）；**不**在 wrapper 里真跑 DT_INIT |
| 9 | loader 的 pending-initialiser 列表 `libc+0xa4f08` | **没人**（真 ld.so 自举时写这张表） | 一行数据种子，走 `Plan.reloc_rows` | L | `link/seed.c6` + `lift/relocs.c6`（§4.3） |
| 10 | 指针表（applet 表等 390 个入口） | 发现期只扫 ET_EXEC 的镜像字 | ET_DYN 扫 RELATIVE/RELR addend | L | `lift/discover.c6::lf_seed_stripped_pointers`（§4.4） |
| 11 | AT_PHDR / AT_ENTRY / AT_BASE | AT_BASE **硬编码 0**（"no interpreter"） | 动态程序：AT_BASE = loader（libc）模块 base | **L** | `module.c6::wm_initial_stack`（§4.5） |
| 12 | argv/envp 的运行时改写 | `adapter.mjs` 的 `directProcessImage` 已经按窗口表重写 | 同左，S5 只需保证行几何 | L | 无（§4.6 只验） |

## 3. 今天失败的精确复现

### 3.1 字面墙（x87，C2）

```
cd /tmp/s5base && ./build/x64lang /tmp/dynroot/bin/busybox \
  --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 --soft-mmu \
  -o /tmp/s5-dyn.wasm --stats ; echo exit=$?
```
```
x64lang: stats backend=direct modules=2 relocs=1540 copies=7 plts=7
/tmp/dynroot/bin/busybox: 0x00000000110541e7 [d9 f3] x87 unsupported by the direct backend
exit=1
```
`/tmp/s5-dyn.wasm` 不存在。`0x541e7` 是 libc 的 `atan2l+8`（D3 §9.3 已记，
4 个 `fpatan` 站点之一），是 S4b 的账，不是本文的。

### 3.2 中和法（C3）

只把 libc 里 24 条 `d9 f0..ff` 逐条换成 `87 c0`（其余字节不动），得到
`/tmp/s5probe/libc.musl-x86_64.so.1`（662,120 B，sha256 `d30843e0…`）。`--survey`
两份镜像 `refused=0`（`module=0 busybox plan=78 reached=34 refused=0`，
`module=1 libc plan=1838 reached=1779 refused=0`），且发射侧
`instructions=80416 unsupported_insns=0`——x87 之外没有别的拒收。**这是 S5 所有
运行时测量的人为前提，任何一条 S5 的运行期结论都带着它。**

### 3.3 TCB 墙（§1 的直接后果）

```
./build/x64lang … --lib /tmp/s5probe/libc.musl-x86_64.so.1 --soft-mmu \
  -o /tmp/s5-base-x87off.wasm --stats          # 9,923,276 B, windows=7 mem_pages=473
node tests/direct_host.mjs /tmp/s5-base-x87off.wasm --expect-exit 0
# x64lang: bad guest address 0x0000000000000000 width 8   (exit 134)
```

**poison 证明失败点就是 `%fs:0` 的消费点**：把 `0x41523` 的 9 字节
`64 48 8b 04 25 00 00 00 00` 换成 `mov $0xcabafebe,%eax`（`b8 be fe ba ca`）+ 4×`90`，
同一命令得到 `bad guest address 0x00000000cabafee6 width 8` = `0xcabafebe + 0x28`
——正是 `0x4152c` 的 `mov %rdx,0x28(%rax)`（canary 写）拿 `%fs:0` 的值当地址。
这条把"读自指针"和"用自指针"两件事分开了，S5a 的验收就靠它。

### 3.4 累进表（每一行是"累计状态 + 同一条命令 C4"）

运行时命令统一是 `node tests/direct_host.mjs <artifact> --expect-exit 0`；发射命令
统一是 C4（`--lib /tmp/s5probe/libc.musl-x86_64.so.1 --soft-mmu`）。产物大小：
前两行和 `+S5d` 是**默认 argv**（`wm_argv_default`）烘出来的，`+S5b` 是
`--argv busybox,echo,hello`；同一状态两种 argv 差 3 B（就是栈上字符串的长度差），
`+S5c` 未单独测。

| 累计状态 | 产物 / 窗口 | 运行时诊断（精确） |
|---|---|---|
| S1–S4a（无任何 S5） | 9,923,276 B / 7 行 473 页 | `bad guest address 0x0000000000000000 width 8`，134 |
| +S5a（TCB 发布） | 9,923,325 B（默认 argv）/ 8 行 489 页 32,047,104 B | `guest trap at 0x000000001104142b reason 4 (unknown control-flow target)`，132 |
| +S5b（LEA 可达性） | 10,493,779 B，`reachable=1916 plan=1916` / 8 行 489 页 | `bad guest address 0x0000000000000000 width 8`，134（G2） |
| +S5c（loader 种子） | 未单独测（比 S5b 多一条 8 字节 store，`relocs` 1540→1541） | `guest trap at 0x00000000100071ba reason 4 (unknown control-flow target)`，132 |
| +S5d（RELATIVE 槽） | **34,337,149 B**（探针树，含探针字节；`--argv busybox,echo,hello` 时 34,337,152 B），`funcs=4197 plan=4192 reached=4192`，`blocks=59369 instructions=231740` | `bad guest address 0x0000000001e8dde8 width 8`，134；fault rip = `0x11065c8e`（`push 0x20(%rsp)`）。同树的 echo argv 是 `0x1e8dd18` |

补充实测：

- **S5b 让 `--lift-all` 变成同义词**：S5b 之后 `reachable == plan == 1916`，
  `--lift-all` 的产物与默认产物 `cmp` 相同（都是 10,493,779 B / sha
  `9d0c8706fd18cdd99e2cfec970463bee0a835f6d833e6be7eafe268797c09812`）。S5 不以
  `--lift-all` 为解法（它只多发射不可达函数，不改语义）。
- **S5d 会大幅放大产物**（基线 → S5d 累计）：`plan 1916→4192`、`funcs
  1818→4197`、`instructions 76151→231740`、`bytes 9.92 MB→34.34 MB`。390 个
  synth seed 是 busybox 的指针表把每个 applet 入口都命名出来的结果，之后每个
  applet 又把自己的被调者拉进计划（1916+390 远小于 4192），所以放大是级联的
  （探针逐条打印，计数命令见 §4.4 验收）。
- 没有 S5 的四条命令，一条都跑不通；**连 `echo hello` 都过不了**这一处
  （§6 第 1 行）。

## 4. 切片（每片独立可落地，S5a → S5e 串行）

顺序理由先说：S5a 最先，因为它决定"后面所有运行期测量是否还能继续"；S5b 是纯
可达性、零运行期风险，越早越好；S5c 是一行数据、且 S3 已经替它把发射端做完；
S5d 是发现期的大改（+33 MB 产物），必须在 S5b/S5c 之后做，否则 `__cstart`/G2 会
先挡住、看不出它有没有把 0x71ba 那座墙推倒；S5e 收口参数与验收。

### 4.1 S5a — 发布 TCB（`%fs:0` 自指针 + TLS 行 + FS base）

- **改哪些文件**
  - `src/x64/link/tls.c6::link_assign_tls`：`if (!lk->tls_any) return 0;`（:121）
    改成"装载器模型"分支——`!lk->tls_any && 程序不止一个模块` 时发布 TCB-only
    布局（`lk->tls_any = 1`、`at = 0` → `tls_used = TLS_TCB_SIZE = 256`、
    `tls_tp = TLS_BASE = 0x20000000`、所有模块 `tls_size` 仍为 0）；
    `src/x64/link.c6` 增 `set_force_tcb()`/`force_tcb()`（照 `tls-tcb.patch` 的形状），
    `src/main.c6::run_direct` 在 `lift_plan` 之前 `x64.link.set_force_tcb(lk->nmod > 1)`
    ——直出分支不走 `dispatch.c6::lift_program`，所以那两处 hunk 不能搬。
  - `src/x64/wasm/module.c6`：`WSoft` 增 `tls_base`（`main.c6` 用 `lk->tls_tp` 填）；
    `WMem` 增 `tls_base`/`tls_host`，`wm_layout` 在行表里按 `soft->tls_base` 找
    TLS 行的 host；`wm_body_wrapper`（:1512）在 `w_begin_body` 之后、
    `wm_body_load_time`（:1438）之前发 §1.2 的两条指令。
  - `src/main.c6::direct_soft_windows`（:1352）**不用改**：它的
    `if (lk != 0 && lk->tls_any)` 在 S5a 之后自然成立，TLS 行因此出现。
- **验收**
  - `--stats` 的 `soft_mmu` 行从 `windows=7 mem_pages=473` 变成
    `windows=8 mem_pages=489 mem_bytes=32047104`（实测值）。
  - 运行从 `bad guest address 0x0` 变成
    `guest trap at 0x1104142b reason 4`（实测）。
  - **负验收 1**：静态单模块产物逐字节不变——`--argv busybox,--list --soft-mmu`
    → 43,040,452 B、sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`
    （`tls_any` 本来就是 0，`force_tcb` 的条件是 `nmod > 1`，静态程序不进）。
  - **负验收 2**：S3 fixture `fixmain --lib libdso.so --soft-mmu --stats` 仍然
    `modules=2 relocs=3 copies=0 plts=1`、exit 7、stdout `42\n`。按 `nmod > 1`
    这个 gate，fixture 也会多一行 TLS，所以 6,655 B/`windows=` 不再是断言，
    **只有行为是**；落地时要实测确认（见下面的收窄选项）。
- **风险**
  - 每张动态产物固定 +1 MiB 内存（TLS 行）+ ~50 B 代码；换来的是 musl 系
    （以及 glibc 系）任何"loader 会建 TCB"的程序都能启动。想收窄有两条路：
    (a) 用 S5c 的 `seed.c6` gate（"模块名含 musl + 偏移在镜像内"），S5a 就得
    依赖 S5c 的顺序，代价是别的 libc 静默没有 TCB；(b) 解析 `PT_INTERP` 并只在
    主模块有解释器时 force——当前 `Elf` 根本不记录 `PT_INTERP`
    （`src/x64/elf.c6:73`–`79` 的 phdr 常量只有 `PT_LOAD`/`PT_DYNAMIC`/`PT_TLS`），
    要为 S5a 扩解析器。本计划选**最粗但可解释**的 `nmod > 1`，与 IR 补丁的
    `force_tcb` 语义一致，并接受 fixture 产物变大。
  - `W_WIN_MAX_ROWS=16` 的检查 `soft->nrows + 1 + nmod > 16`：5 行 soft + 1
    scratch + 2 模块 = 8，离上限还有 8 行。
  - `W_WIN_MAX=16` 的 `wm_win_add` 在 8 行时不会溢出。

### 4.1b S5a 实测（发布 TCB）

**落地形态**：`tools/x64lang/patches/d3-s5a-tcb.patch`（`patch -p1`，接在 §0 的
十一张补丁之后），`src/x64/link/tls.c6` +17/−4、`src/x64/link.c6` +27、
`src/main.c6` +13、`src/x64/wasm/module.c6` +60，合计 **+117/−4**，没有一行落在
`src/x64/lift/`、`src/x64/wasm/lower.c6`、`blocks.c6`、`encode.c6` 里。三处与 §4.1
的字面写法不同，理由一并记下：

| §4.1 写的 | 实测怎么写 | 为什么 |
|---|---|---|
| `link_assign_tls` 自己判 `!tls_any && nmod > 1` | `!lk->tls_any && force_tcb()`；gate 在 `run_direct` 里 `lk->nmod > 1` | `tls.c6` 够不到 `plan`/`nmod`，而且要和 IR 补丁的 `force_tcb` 同形（一个进程级模式，`module_mode()` 的同款形状） |
| `WSoft.tls_base` 由 `main.c6` 填 | 填在 `direct_soft_windows`：`lk->tls_any ? lk->tls_tp : 0` | 那是唯一同时看见 TLS 决策和窗口行的地方；0 = 本次构建不发布 TCB，`wm_body_wrapper` 因此一个字节都不发 |
| `wm_layout` 按 `soft->tls_base` 找 TLS 行 | 同左，另在 `WMem` 里也存一份 `tls_base`/`tls_host` | 行按 base 排序过，`kind==2` 还有 stack 和 rt 两行，只有 base 能唯一命名 TLS 行 |

**监控方独立复核**（另建 `/tmp/ch12`：十一张补丁 + 本片共十二张 `-p1` 全干净、
`sh build.sh` 通过）：静态单模块产物仍是 42,202,113 B / sha256 `fb2f5fa3…`（负验收 1
成立）；用 `/tmp/s5probe/libc.musl-x86_64.so.1`（24 个 x87 站点全换成 `87 c0`，sha256
`d30843e0…`）配镜像自带的 busybox，`soft_mmu=1 windows=8 mem_pages=489
mem_bytes=32047104`（与本节逐字相同，产物 9,609,601 B）；运行侧 A/B：十一张补丁树
`bad guest address 0x0000000000000000 width 8`（exit 134），十二张补丁树
`guest trap at 0x000000001104142b reason 4 (unknown control-flow target)`（exit 132）
——墙确实从"TCB 没人写"挪到 `__cstart` 只被 `lea` 命名（S5b）。单元测试
`wasm/module` 186/0、`blocks` 13/0、`lower` 4/0、`encode` 4/0、`lift` 512/0、`link` 52/0。
未能复核的一项：`/tmp/d3s1/out/d2-subset.sh` 已随 `/tmp` 清理消失（本轮多个施工目录
都被清过），所以 D2 子集这一条既不是绿也不是红，是**未测**。

**现象 1：`--stats` 的 `soft_mmu` 行多一行**（C4 同一探针对、同一条命令）

| 累计状态 | 产物 | `soft_mmu` 行 |
|---|---|---|
| 十一张补丁（无 S5a） | 9,609,555 B | `soft_mmu=1 windows=7 mem_pages=473 mem_bytes=30998528` |
| **+S5a** | **9,609,601 B（+46 B）** | **`soft_mmu=1 windows=8 mem_pages=489 mem_bytes=32047104`** |

8 行布局（宿主读 `__w_win_table`，与 §1.1 预测逐字相同）：

| # | guest base | size | host | kind |
|---|---|---|---|---|
| 0 | `0x100` | `0xf00` | `0x0` | 0 scratch |
| 1 | `0x4000000` | `0x400000` | `0x10000` | 4 heap |
| 2 | `0x6000000` | `0x10000` | `0x410000` | 2 rt |
| 3 | `0x10000000` | `0xc7000` | `0x420000` | 1 mod0 |
| 4 | `0x11000000` | `0xa6000` | `0x4e7000` | 1 mod1 |
| 5 | **`0x20000000`** | **`0x100000`** | **`0x58d000`** | 2 **TLS** |
| 6 | `0x80000000` | `0x1000000` | `0x68d000` | 3 mmap |
| 7 | `0x7fffff010000` | `0x801000` | `0x168d000` | 2 stack |

**现象 2：墙往前挪一格**（`node tests/direct_host.mjs <产物> --expect-exit 0`）

| 累计状态 | 运行时诊断（精确） | 退出 |
|---|---|---|
| 十一张补丁 | `x64lang: bad guest address 0x0000000000000000 width 8` | 134 |
| **+S5a** | **`x64lang: guest trap at 0x000000001104142b reason 4 (unknown control-flow target)`** | **132** |

TCB 真的被写了，不只是"没再坏地址"：同一产物在宿主里 `_start()` 抓 trap 之后读线性
内存，`0x58d000 = 0x0000000020000000`（`%fs:0` 自指针 = TP）而
`0x58d028 = 0x9e3779b97f4a0015`——正是 `__init_ssp` 通过自指针写下的 canary，也就是
guest 真的**用过**那个自指针（对应 §3.3 的 poison 证明：读和用两件事都到了）。

**负验收 1：静态单模块逐字节不变**：`/tmp/bb/busybox --argv busybox,--list
--soft-mmu` → **42,202,113 B**、sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12
c087dbc82aa82077ee7cdd1549b7`，S5a 前后**同一个 sha**（`soft_mmu=1 windows=7
mem_pages=484 mem_bytes=31719424` 也一字不变）。注意这个 sha **不是** §5.4 记的
`94dce234…`（43,040,452 B）：本链含 `d5-s0-data-carve` + `d5-s1-memory` +
`d5-s2-code-chunks`，同一份输入会把可重建的镜像字节改发成代码并重新切段，
少 838,339 B——`fb2f5fa3…` 就是 D5 那几片的登记值（`docs/x64lang-lifter-memory.md`），
S5a 只负责守"前后不变"（**S5f 之后**这条命令读 `7a6530ed…`，大小与 5 行 `--stats` 都不变，见 §6.1.9）。1:1 形状（不带 `--soft-mmu`）的静态产物同样 `cmp` 相同 **S5g 之后**同一条命令读 `45e9b643…` / **42,203,967 B**（cmovcc 写宽度是真语义变更，大小也动了，见 §6.1.10）。
（38,910,334 B、sha256 `7ab969b6a5b7ceb1582a8704f936c009c93dc8cc17240a18d71d81f7
32128b26`），`--survey` 的 `refused=0`/`plan=1916 reached=1813` 也一字不变。

**负验收 2：S3 fixture 行为不变**：`fixmain --lib libdso.so --soft-mmu` →
`modules=2 relocs=3 copies=0 plts=1`、宿主 **exit 7**、stdout **`42\n`**（3 B，
`--expect-out` 逐字节）。它**会**多一行 TLS：`windows=7→8`、`mem_pages=451→467`、
产物 7,312→7,358 B（+46 B，与动态对同一个数），所以这里只断言行为。

**单元测试**：`module` **186/0**、`wasm/blocks` **13/0**、`wasm/lower` **4/0**、
`wasm/encode` **4/0**、`lift` **512/0**、`link` **52/0**（S5a 没加测试，也没有
一条既有断言需要改）。

**补丁本身**：全新 `51efc9f` 副本依次 `patch -p1` 十二张补丁全部干净（S5a 这张
零 offset/零 fuzz），`diff -r src` 与施工树完全相同，`sh build.sh` 通过
（22,261,019 B / 64,128 符号），新构建的二进制重出的动态产物 `cmp` 相同
（sha256 `afe613e4abd89dd80db3be93650ce05f4e72ebeb6fe67775c98d77fa53a61070`）、
静态产物 `cmp` 相同。

**与 §3.4 那张表的差额**：表里记的 S5a 是 9,923,325 B / 9,923,276 B（无 D5 的树），
本链同一点是 9,609,601 B / 9,609,555 B；**窗口三项（`windows=8 mem_pages=489
mem_bytes=32047104`）与运行期那一行完全一致**，所以增量只来自 D5 的产物缩小，不是
S5a 的语义差异。

**S5a 不修的事（诚实清单）**

1. **S5b 就是新的第一堵墙**：`0x1104142b` 是 `__cstart`，它只被 `_start` 的
   `lea -0x5e(%rip),%rax; jmp *%rax` 命名，`wm_mark_reachable` 看不见
   RIP-relative 的 `disp`（增量不是绝对地址）→ reason 4。S5a 把"坏地址"换成
   "不可达目标"，性质从数据变控制流。
2. **S5c**：loader 的 pending-initialiser 表 `libc+0xa4f08` 仍然没人写，S5b 之后
   的墙是 `0x100071ba`。
3. **S5d**：ET_DYN 的 RELATIVE/RELR addend 对发现期仍不可见，390 个指针表入口
   （applet 表）没有被命名，产物不会从 9.61 MB 级涨到 34 MB 级，栈行尾部那处
   `bad guest address 0x1e8dd…` 连位置都还没出现。
4. **S5e**：TCB 只写了 `%fs:0` 和 `%fs:0x28`（后者还是 guest 自己写的）；
   `0x20`（sysinfo）/`0x30`（tid）/`0x38`（detach_state）/`0x88`（robust_list）/
   `0xa8`（locale）都是 0，所以 `mbsrtowcs`/`btowc` 一族（IR 链的 F1）仍会空指针；
   `AT_BASE` 还是硬编码 0；`--wasm-case` 那条 argv 通道没跑过。
5. **不做且继续不做**：TLS block/DTV（`%fs:0x8` 全库只有 `dlsym` 一处）、线程、
   wrapper 里跑 DT_INIT/DT_INIT_ARRAY。
6. **一处 fail-closed 的局限**：TLS 行按 `base == tls_tp` 匹配，即只有"TP 就是窗口
   base"的 TCB-only 布局能命中。真有 `PT_TLS` 的直出程序会把 block 放在 TP 之下，
   匹配不到行 → 不发自指针，与打补丁前一样（这类程序今天不存在于直出路径）。
   S5e 若要扩，按"包含 TP 的行 + 行内偏移"取 host 即可。
7. **未测量**：`/tmp/d3s1/out/d2-subset.sh`（D2 子集 32 ok）在本机不存在
   （`/tmp/d3s1` 已被清理），这条没跑；S3 fixture 也是**重建**的
   （`/tmp/d3s3/fix` 同样不在，按 §393 的配方用 llvm-19 的 clang 重造：
   `/tmp/s5a/fix/fixmain` 与 `/tmp/s5a/fix/libdso.so`），产物 7,312 B 与记录的
   6,655 B 不同
   （编译器版本差异），只有行为可比。

### 4.2 S5b — 可达性跟 RIP-relative LEA（`__cstart` 这一类"只被地址命名"的函数）

- **改哪些文件**：`src/x64/wasm/module.c6::wm_operand_fn`（:1962）加一个
  `Insn *in` 参数；`K_MEM && rip && reg==NONE` 分支从 `o->disp` 改成
  `in->addr + (u64)in->len + (u64)o->disp`（`wl_addr` 在 lower.c6:967，
  加法在 :971，直出解码走的就是这条）；`disp` 是相对下一条指令的**增量**，
  不是绝对地址。两个调用点
  （`wm_mark_reachable` :2022 的 `in->dst`/`in->src`）传 `in`。
- **为什么是 bug 不是缺口**：`wm_operand_fn` 的注释写的是"decoder-resolved
  displacement is the absolute address"，但解码器 `read_rm`（decode.c6:1192，
  RIP 分支在 :1227–1229）对 RIP-relative 只做 `disp = sext(imm32, 32)` 再存进
  `out->disp`——负数是 `0xffffffff…` 的 u64，`lea f(%rip),%rax` 永远对不上
  `fns[].addr`，`wm_mark_data_ptrs`（镜像字扫描）也救不了它——`_start` 那条
  `lea -0x5e(%rip),%rax # 4142b; jmp *%rax` 就是这类。
- **验收**
  - `--survey` 的 `reached=` 从 **1813** 变成 **1916**（= `plan=`）；发射统计
    `reachable=1916 plan=1916 direct_functions=1916`（实测）。
  - 运行：`guest trap at 0x1104142b reason 4` → `bad guest address 0x0 width 8`
    （G2，下一片正好接上）。
  - **负验收**：静态产物 sha 仍是 `94dce234…`。若它变了，说明静态 busybox 里也
    有被漏掉的 LEA 命名函数——那是**真发现**，要单独解释，不能当成"顺带"。
- **风险**：可达函数变多（1916 vs 1813），产物从 9.92 MB 级涨到 10.49 MB 级，
  `--lift-all` 因此变成同义词（§3.4）。`skip` 过滤保留在 `wm_operand_fn` 里，
  不会把"不是函数起点"的地址拉进来。

### 4.2b S5b 实测（可达性跟"有控制流用途"的 RIP-relative LEA）

**落地形态**：`tools/x64lang/patches/d3-s5b-lea-reach.patch`（`patch -p1`，接在
§4.1b 的十四张补丁之后），只动 `src/x64/wasm/module.c6`，**+122/−11**；
`src/x64/lift/` 一个字节没动，`lower.c6` / `blocks.c6` / `encode.c6` 也没动。
三处与 §4.2 的字面写法不同，理由一并记下：

| §4.2 写的 | 实测怎么写 | 为什么 |
|---|---|---|
| `wm_operand_fn` 加 `Insn *in`，`K_MEM && rip` 分支一律换成 `in->addr+len+disp` | 新增 `wm_rip_addr`（算地址）、`wm_lea_addr`（认 lea 形状）、`wm_indirect_reg`（认间接转移）；`wm_mark_reachable` 按**函数**维护 `u64 mat[16]`：`lea` 只**记录**地址，`jmp *reg` / `call *reg` 才把它**变成边** | "LEA 一律成边"会动静态产物（下面"没做的那一半"有实测），而 `__cstart` 这条边的形状本来就是"地址交给了控制流" |
| `wm_operand_fn` 的 `K_MEM` 分支保留、只改换算 | 整个分支删掉，只留 `K_IMM` | 那行的注释写 "decoder-resolved displacement is the absolute address"，实测是错的（`decode.c6::read_rm` 只做 `disp = sext(imm32,32)`，是**从指令末尾起的增量**）；留着它等于留一条永不命中的死路，还会把"disp 数值恰好等于某函数地址"这种巧合当边 |
| 两个调用点传 `in` | `wm_operand_fn` 不再需要地址算术（只认 `K_IMM`），循环里直接读整条 `Insn` | 地址来源变了：`K_MEM` 的地址现在由 `mat[]` 决定 |

**实测纠正 §4.2 的前提**：这条链上 `__cstart`（`0x1104142b`）**早就在计划里**——
S5a 之后 `--survey` 的 `plan=1916` 就已经是 1916，`wm_fn_slot` 能查到 **slot 472、
`size=50`、`skip=0`**。缺的不是"发现/计划"，是**发射端的可达性走查**
（`wm_mark_reachable`）没把地址命名当成边，于是没有 body，`jmp *%rax` 落上去就是
reason 4。所以本片 `plan=`、函数编号与顺序一字不变，只动 `reached=` 与产物体量。

**跟哪些形式**

| 形式 | 跟不跟 | 依据 |
|---|---|---|
| `lea f(%rip),%r64` → `jmp *%r64` / `call *%r64`（同函数、同寄存器） | **跟** | 值就是本函数的 next pc，是 CFG 边；`__libc_start_main` 的 `lea -0x5e(%rip),%rax # 4142b; pop…; jmp *%rax` 正是这条（实测 `0x11041482 → 0x1104142b`） |
| 立即数 `mov $f,%r64` / `movq $f,cell(%rip)` | 跟（原有规则不动） | 解码器已把立即数解析成架构值 |
| `lea` 的值当**函数指针**用：传给 helper 的实参、写进 sigaction/表槽、放进栈 | **不跟** | 不是本函数的控制流边；发现侧本来就把这种入口记成可选候选（`lf_seed_code_ref` 的 `cand`），由 `skip` 规则决定，不由这条走查决定 |
| `lea f(%rip),%eax`（32 位目标）、带 base/index、带 `0x67` | 不跟 | 不是 64 位指针 / 有效地址是运行期值（与 `lf_startup_addr` 同一条形状规则） |
| `mov %rax,%rdx; jmp *%rdx`（先搬寄存器） | 不跟 | 需要跨寄存器的值跟踪；本轮墙用不到，留作未做项 |

**假阳性护栏**（D5 的 carve 依赖"可达指令位图"，所以每条都要在）

1. `wm_fn_slot` 只认**计划里函数的精确起点**，`skip` 的照旧拒绝——地址不是函数起点
   就什么都不发生；
2. `mat[]` 里任何**其它写**（`dst` 是 GPR 且不是这条 LEA）都会清掉该寄存器，陈旧
   地址不可能成边；`jmp/call *reg` 消费后也清；
3. `lea` 必须 64 位目标、无 base、无 index、无 `0x67`；
4. 只认 `M_JMP_IND`/`M_CALL_IND`（解码器把 `ff /4`、`ff /2` 与 `rel32` 的
   `M_JMP`/`M_CALL` 分开，实测第一版只写 `M_JMP` 时**一条边都没命中**——这里踩过一次）；
5. 静态单模块的 `data_bytes` / `dropped_code_bytes` / `data_segments`
   （`294227 / 840248 / 264`）**逐字不变**，即 carve 结果没动。

**实测增量（同一条 C4 命令，累计状态 = S5a vs +S5b）**

| 项 | S5a（十四张） | **+S5b（十五张）** |
|---|---|---|
| `reachable=` / `plan=` / `direct_functions=` | `1813 / 1916 / 1813` | **`1815 / 1916 / 1815`** |
| `funcs=` / `blocks=` / `instructions=` | `1818 / 18965 / 76151` | **`1820 / 18970 / 76180`** |
| 产物 | `9,609,601 B` | **`9,615,015 B（+5,414）`** |
| `data_bytes` / `dropped_code_bytes` / `data_segments` | `1138495 / 318996 / 661` | **`1138378 / 319113 / 660`** |
| 窗口 | `windows=8 mem_pages=489 mem_bytes=32047104` | **一字不变** |
| 运行（`node tests/direct_host.mjs <产物> --expect-exit 0`） | `x64lang: guest trap at 0x000000001104142b reason 4 (unknown control-flow target)`，**132** | **`x64lang: bad guest address 0x0000000000000000 width 8`，134** |

`+2` 是**谁**：把两棵树的可达集合各打一遍再 `comm`，新增恰好两条——
`0x1104142b`（`__cstart`）和 `0x1106acac`（`__cstart` 第一条
`call 6acac` 的被调者，级联，不是新机制）。删除集合为空。

**`--survey`（镜像对，前后）**

```
前: survey backend=direct plan=1916 reached=1813 emitted=1916 functions=1921 blocks=20029
    structured=1606 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 refused=0
    instructions=80416 syscalls=503 blocks_model=20029 lifter_blocks=18113
    module=0 busybox plan=78 reached=34 /
    module=1 libc plan=1838 reached=1779
后: survey backend=direct plan=1916 reached=1815 emitted=1916 functions=1921 blocks=20029
    structured=1606 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 refused=0
    instructions=80416 syscalls=503 blocks_model=20029 lifter_blocks=18113
    module=0 busybox plan=78 reached=34 /
    module=1 libc plan=1838 reached=1781
```

`functions=`、`blocks=`、`instructions=`、`refused=`、`busybox` 那一行全不变：只多
两条 libc 的可达函数，没有多解一条指令、没有多认一个块。

**没做的那一半（本片最贵的实测数字）**："LEA 一律成边"我也实现了并测了——它把
动态对推到 `reachable=1916 plan=1916`、`10,165,461 B`（§3.4 记的那个 10.49 MB 级），
但**静态单模块产物跟着动**：

| 静态 `/tmp/bb/busybox --argv busybox,--list --soft-mmu` | 一律成边 | 只跟控制流用途 |
|---|---|---|
| `reachable=` / `plan=` | `3930 / 3932`（+14） | `3916 / 3932`（不变） |
| 产物 | `42,278,584 B`，sha `fbfab3c2cb7cc0ae05ba5744ddf04dadb2d02a0436a57e7093776fa20b7fc6c2` | **`42,202,113 B`，sha `fb2f5fa3…`（= 登记值）** |
| `data_bytes` / `dropped_code_bytes` / `data_segments` | `293092 / 841383 / 254` | `294227 / 840248 / 264`（不变） |

那 14 个是**真发现**（不是数据字节被当代码：全部落在 `.text`，逐条对过 `objdump -d` 的
反汇编），来源是 **13 个不同的 LEA 目标 + 1 个级联**（被它们直接调用）。其中 12 个
是 `lea f(%rip),%rsi; call helper` 形状——把比较/处理函数当**实参**交给 helper 的
回调；第 13 个是 `lea rt_sigreturn(%rip),%rax; … mov %rax,0x10(%rsp)`，往
`rt_sigaction` 的 `sigaction` 结构里填 `SA_RESTORER`（`0x8(%rsp)` 的 `0x4000000`）
和 `rt_sigreturn` 蹦床（`0x4b603b`：`mov $0xf,%rax; syscall`）。它们今天没有 body，
所以凡是运行到这些回调的路径都会 reason 4；405 applet 的用例没走到，所以今天的
parity 是绿的。**要不要发射它们是一个"门禁/基线"决定，不是一个可达性 bug**：本片
按 §4.2 的负验收把它留在门外，把数字记在这里，供决定是否重定
`fb2f5fa3…` 的人使用。这也是 §4.2 那句"若静态 sha 变了……要单独解释"的兑现。

**与 §3.4 那张表的差额**：§3.4 的 `+S5b` 行是 `10,493,779 B / reachable=1916
plan=1916`，那是"一律成边"的树（且无 D5）；本链落地的是控制流半边，所以是
`9,615,015 B / 1815`。两个差额要分开读：树差（D5 的产物缩小）见 §4.1b 末段，
规则差就是上面那 101 个"值"命名函数。

**负验收**

1. 静态单模块 `42,202,113 B / sha fb2f5fa3…` 前后同一个 sha，`reachable=3916
   plan=3932`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264`
   逐字不变（`cmp` 也相同）；`--survey` 的
   `plan=3932 reached=3916 emitted=3930 functions=3935` 同样一字不变，即四项增量
   全为 **0**；
2. 405 applet parity：`applets 405, cases 405, byte-identical 405, mismatched 0,
   excluded 184`（同一个 `X64LANG_BIN`）；
3. 单元测试：`lift 512/0`、`wasm/module 186/0`、`link 52/0`、`decode 129/0`、
   `elf 20/0`、`wasm/blocks 13/0`；
4. 全新 `51efc9f` 副本 → 十四张 + 本片共十五张 `-p1` 全干净（零 offset/零 fuzz）→
   `diff -r src` 与施工树完全相同 → `sh build.sh` 通过（22,470,603 B / 64,409 符号，
   与施工树同一个二进制大小）→ 新二进制重出的动态产物 `cmp` 相同、静态 sha 相同。

**下一堵墙**：`bad guest address 0x0000000000000000 width 8`（134），就是 §4.2 记的
**G2**、§4.3 的 loader 域数据种子（`libc+0xa4f08` 那张 pending-initialiser 表）——S5c
正好接上。**另一个风险面**：动态对里仍有 **101** 个计划内函数（`1916−1815`）只被
"值"形式命名，没有 body；它们是下一批 reason-4 的候选（§3.4 的 34 MB 级要到 S5d
才出现），但要不要现在就把它们拉进来，取决于上面那个静态基线决定。

### 4.2c value-named 函数发射实测

**这一片兑现 §4.2b 最后留下的那个问题**：`plan=4192` 里有 **332** 个计划内函数只被"值"
命名（没有立即数、没有控制流边），S5e 之后动态对的墙正好落在其中一个上。结论先说：
**值命名在默认直出路径上发射**（不需要 `--lift-all`），墙从 `0x11041453 reason 4` 移开
（客人跑完 `main`，退出码 127 = 原生同一个调用的行为）；单模块路径由
`wm_nmod(img) <= 1` 挡住，登记值 `42,203,967 B / sha 45e9b643…` 逐字节不变。

**墙上的地址是怎么来的**（`/tmp/dynroot/bin/busybox` + 中立化 libc，`--soft-mmu`，默认直出）

```
$ build/x64lang /tmp/dynroot/bin/busybox --lib <libc> --soft-mmu -o dyn.wasm --stats
x64lang: stats backend=direct funcs=3865 blocks=54774 instructions=211370 syscalls=454
         bytes=30370505 structured=2899 dispatcher=961 reachable=3860 plan=4192
         direct_functions=3860 direct_insns=211370 unsupported_insns=0
$ node tests/direct_host.mjs dyn.wasm --expect-exit 0
x64lang: guest trap at 0x0000000011041453 reason 4 (unknown control-flow target)      # 132
```

`0x11041453` 是 libc `__cstart` 里那条 `call *%r12`。`%r12` 的值一路这样进来（反汇编原文，
bb 是剥符号的，反汇编器只能给出 `__libc_start_main@plt+…` 的偏移）：

```
busybox  0x6ed7: lea 0xbe332(%rip),%rsi      # c5210 <stderr+0x8>
         0x6ee7: mov (%rdi),%esi             # argc
         0x6ee9: lea 0x8(%rdi),%rdx          # argv
         0x6eed: lea 0x982d5(%rip),%r8       # 9f1c9 <_fini>
         0x6ef4: xor %r9d,%r9d
         0x6ef7: lea -0xefe(%rip),%rcx       # 6000 <_init>
         0x6efe: lea 0x600(%rip),%rdi        # 7505  <- main，放进第一个实参
         0x6f05: jmp 6020 <__libc_start_main@plt>

libc     0x4145d: push %r12
         0x4145f: movslq %esi,%rax
         0x41462: mov %rdi,%r12              # main 进了 %r12
         0x41466: lea 0x8(%rdx,%rax,8),%rdi  # __init_array 游标（%rax = argc）
         0x41475: call 26d40
         0x4147f: mov %r12,%rdi              # main 又回到第一个实参
         0x41482: lea -0x5e(%rip),%rax       # 4142b <__cstart>
         0x4148d: jmp *%rax

libc     0x4142b: push %r13
         0x4142d: movslq %esi,%rax           # argc
         0x41430: push %r12
         0x41432: lea 0x8(%rdx,%rax,8),%r13  # __init_array 游标
         0x41437: mov %rdi,%r12              # 第三次 %rdi -> %r12
         0x4143a: push %rbp
         0x4143b: mov %rdx,%rbp              # argv
         0x4143e: push %rbx
         0x4143f: mov %rax,%rbx              # argc
         0x41442: sub $0x8,%rsp
         0x41446: call 6acac
         0x4144b: mov %ebx,%edi
         0x4144d: mov %r13,%rdx
         0x41450: mov %rbp,%rsi
         0x41453: call *%r12                 # <- 墙
         0x41456: mov %eax,%edi
         0x41458: call 14096 <exit>
```

要看清的两点：

1. **`main` 的地址不是从任何指针表里读出来的**，它走**实参**：busybox `_start` 用
   `lea` 把它放进 `%rdi`（SysV 第一个实参）然后跳 PLT；libc 侧 `%rdi → %r12`，最后
   `call *%r12`。`%rdx` 那张表是 `__init_array`（`lea 0x8(%rdx,%rax,8),%r13`，`%rax`
   是 argc），与 `main` 无关。所以"查重定位槽/查指针表"这条命名路线**在这堵墙上不存在**；
   唯一可能的规则是"转移时这个值还在 ABI 实参寄存器里"。
2. **地址跨了两个模块、三次寄存器拷贝和一个 PLT**：`lea` 在模块 0 的 `_start` 里，
   `call` 在模块 1 的 `__cstart` 里，中间的 `%rdi→%r12` 是普通 64 位拷贝。
   任何"函数内、单寄存器"的跟法（S5b）都看不到它——这就是为什么这堵墙在
   S5b/S5c/S5d/S5e 之后才露头。

**跟哪些形式、各多少条（同一走查上加计数器实测，探针同上）**

| 形式 | 跟不跟 | 看到的候选 | 新增可达 | 不是计划起点被拒 | `skip` 拒 |
|---|---|---|---|---|---|
| (b) 转移时值仍在 ABI 实参寄存器（rdi/rsi/rdx/rcx/r8/r9） | **跟** | 16,586 | **157** | 15,834 | 0 |
| (c) 值被写进内存 / `push` | **跟** | 581 | **64** | 476 | 0 |
| (d) 64 位 `mov %r,%r` 拷贝（只搬运，不自己命名） | **跟** | 1,364 次拷贝带着值 | 0（留给 (b)/(c) 消费） | — | — |
| 重定位行（宽 8）的 `value` | **不跟** | 1,540 行（835 行指向计划起点） | 0 | 705 | 0 |
| `cmov` 等条件搬运、跨函数的寄存器携带、非实参寄存器的 `lea`、32 位 `lea` | 不跟 | — | 0 | — | — |

"候选"是一条形式在**已可达**函数里看到的、确实带着代码地址的值；同一个值会在多条转移上
重复出现（所以"新增"远少于"候选"）。值命名直接新增 157+64 = **221** 个 body，另外
**78** 个是它们体内直接 `call rel32` 的级联，`reachable` 一共 3860 → 4159（**+299**），
正好对上 §4.2b 的 332：332 − 299 = **33** 个仍然只被值命名（见下）。

**重定位行那条为什么被拒绝**：1,540 行里 835 行的 `value` 是计划起点，但**没有一行带来
新 body**。`wm_mark_data_ptrs` 按 `modbase - image_base` 平移**整段 PT_LOAD 的每个字**，
而 RELA 的 addend（`.rela.dyn` 在 PT_LOAD 里）、RELR 的隐式 addend、`.dynsym` 的
`st_value` 都在其中，平移后正好等于计划地址：也就是说"行里的地址"今天已经被这条**粗
规则**捡到了。它依赖"链接器把值写进文件"和"shift 恰好是模块基址差"两个巧合，但把行的
`value` 再走一遍是零收益死代码，所以不进代码；命名的权威仍是行本身
（`@x64_apply_relocs` 存的就是它），注释里留一句。

**默认路径，不是 `--lift-all`**：本片改的是 `wm_mark_reachable`，`--backend=direct` 的
默认路径直接受益；`--survey` 的 `reached=` 与 `--stats` 的 `reachable=` 同步变化，
`plan=` / `emitted=` / `functions=` / `blocks=` / `refused=` 一字不变：

```
前: survey backend=direct plan=4192 reached=3860 emitted=4192 functions=4197 blocks=59369
    structured=3143 dispatcher=1049 cfgs_irreducible=673 cfgs_indirect=269 refused=0
    instructions=231740 syscalls=504 blocks_model=59369 lifter_blocks=55177
    module=0 name=busybox plan=2345 reached=2070 /
    module=1 name=libc.musl-x86_64.so.1 plan=1847 reached=1790
后: survey backend=direct plan=4192 reached=4159 emitted=4192 functions=4197 blocks=59369
    structured=3143 dispatcher=1049 cfgs_irreducible=673 cfgs_indirect=269 refused=0
    instructions=231740 syscalls=504 blocks_model=59369 lifter_blocks=55177
    module=0 name=busybox plan=2345 reached=2320 /
    module=1 name=libc.musl-x86_64.so.1 plan=1847 reached=1839
```

**没有设 fan-out 上限**：+299 body、产物 `30,370,505 → 32,640,342 B`
（**+2,269,837，+7.47%**），其中 busybox 2070→2320（+250）、libc 1790→1839（+49）。
S4 那个"≤16 模块 × 约 20 KiB"是另一类量级；这里是 299 个**已经在计划里**的函数，每个
body 的大小由它自己的指令数决定，走查只认计划起点、不会凭空造函数，级联也被计划表限住。
加一个"每模块最多 N 个"的帽子只会把 body 悄悄漏掉，而漏 body 在运行期表现为 reason-4
trap（正是本片要消灭的东西），不是编译错误——所以不设；代价就是这 2.27 MB，明码记在这里。

**假阳性护栏（每条都对着一个实测数字）**

1. **只认计划里函数的精确起点**（`wm_fn_slot`），`skip` 行照旧拒绝：候选 17,167 个里
   **16,310** 个被拒（(b) 15,834 / (c) 476），`skip` 拒绝 **0** 个。被拒的绝大部分是
   数据地址、`.text` 里的非起点、以及别的窗口里的地址——它们不在计划表里，所以
   "数据看起来像名字"不可能变成函数；
2. **单模块返回 NONE**：`wm_value_entry` 在 `wm_nmod(img) <= 1` 时直接返回 `WBN_NONE`，
   静态产物 `42,203,967 B / sha 45e9b643…`（`cmp` 逐字节相同）、`--stats` 逐字不变；
3. **`mat[]` 的失效规则沿用 S5b**：任何其它写（dst 是 GPR 且不是这条 `lea`/拷贝）清空
   该寄存器，`jmp/call *reg` 消费后也清空，所以陈旧的地址不可能变成名字；
4. **只认 ABI 实参寄存器**（不用"全部寄存器"）：否则每个函数的局部 `lea`（数组基址、
   字符串基址）都会被当成名字；`lea` 落点不是计划起点就什么也不发生。

**剩下 33 个为什么仍不可达**（`plan 4192 − reached 4159`）：它们是**发现侧**种子
（`lea` 落点在 `.text`／重定位 addend）而已，发射侧的四种值形式都看不到：

- **例子 1**（busybox）：`0x21dfd` 这个片段里 `0x21e15 lea -0xd87(%rip),%rbx # 21095`、
  `0x21e69 lea -0xe65(%rip),%rbx # 2100b`，`0x21fe0 call *%rbx` 确实消费它；但
  `0x21dfd` **本身不在计划里**（没有任何东西命名这个片段），走查根本不解这条片段。
  这不是值规则的漏，是片段没人命名——`0x2100b` 只是被"落点在 `.text` 的 `lea`"种下的。
- **例子 2**（libc `glob`）：`0x1ab80 lea 0x413f4(%rip),%rax # 5bf7b` 之后
  `0x1ab8a cmove %rax,%r9`：条件搬运不是普通拷贝（一个分支是这个地址，另一个是旧的
  `%r9`），要跟就得做跨基本块的值合并，超出 `mat[]` 的"每函数、直线"模型。

**验收**

| 项 | 前（23 片基线） | 后 |
|---|---|---|
| `--stats`（默认直出，`--soft-mmu`） | `reachable=3860 plan=4192 direct_functions=3860 direct_insns=211370 bytes=30370505 blocks=54774 instructions=211370 syscalls=454 structured=2899 dispatcher=961 funcs=3865` | `reachable=4159 plan=4192 direct_functions=4159 direct_insns=229803 bytes=32640342 blocks=58910 instructions=229803 syscalls=501 structured=3117 dispatcher=1042 funcs=4164`（`unsupported_insns=0` 两列都是） |
| 产物 | `30,370,505 B` | `32,640,342 B`（+2,269,837；sha `5eddb1cc…`，重出 `cmp` 相同） |
| 运行 | `guest trap at 0x11041453 reason 4`，**132** | **`prog: applet not found`，127**（原生 `ld-musl … busybox prog` 同样是这两行、127） |
| `--survey` | `plan=4192 reached=3860 emitted=4192 functions=4197 blocks=59369 refused=0` | `plan=4192 reached=4159 emitted=4192 functions=4197 blocks=59369 refused=0` |
| 静态单模块 `--argv busybox,--list` | `42,203,967 B`、sha `45e9b643…`、`reachable=3916 plan=3932 direct_functions=3916`、`data_bytes=294227 dropped_code_bytes=840248 data_segments=264` | **一字不变**（`cmp` 逐字节相同） |
| 405 applet parity | — | `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`（26.1 s，jobs=8） |
| 单元测试 | — | `module 186/0`、`lift 512/0`、`link 52/0`、`decode 129/0`、`elf 20/0`、`blocks 13/0`、`lower 4/0`、`encode 4/0` |

静态那颗钉子的沿革（三处都是各自链位上的绿值，本片一个都没动）：
`42,202,113 B / fb2f5fa3…`（S5f 重排之前）→ `42,202,113 B / 7a6530ed…`（`d3-s5f-push-mem`
之后）→ **`42,203,967 B / 45e9b643…`**（`d3-s5g-cmov-width` +1,854 B 之后，也就是本片
接上的位置）。

**fixture（钉行为，两个方向都有）**：`tests/fixtures/s5f/` 四个源文件 + `tests/run.sh`
的 `M2 L15` 十三条 ok。`vn_main` 让 `_start` 把 `cb_value` 放进 `%rdi` 交给模块 1、模块 1
用 `call *%rax` 调它；另外模块 1 自己还有一张表槽，指向一个静态回调（DSO 用 `-s` 链接：
剥过的镜像才走 S5d 的 RELATIVE addend 种子，那个回调也才进计划——发行版的 DSO 同样是
剥过的）→ **本片出 42（= cb_value(43)，表槽那一路返回 6 也加进来了），基线出
`guest trap at 0x1100100f reason 4`（132），缺的正是 `cb_value` 的 body**。
`vn_main_data` / `vn_main_mid` 先跑正例（所以 `plan=6`、`direct_functions=6` 与正例
一致），再把"数据对象地址"和"真函数 +1 的地址"用同样的实参形式递过边界再调用 → 必须
**仍是 reason 4（132）**。这条负例挡的是"把值按所在函数向下取整"的善意放宽：那样数据就
会被当成函数跑起来。

**补丁与文件**：`tools/x64lang/patches/d3-s5f-value-names.patch`（`-p1`，接在
`d3-s4b2-fyl2xp1-singular` 之后，是本链第 25 片）。`src/x64/wasm/module.c6` **+147**（三个新 helper：
`WM_ARG_REG`/`wm_value_entry`/`wm_reach_slot`/`wm_value_args`/`wm_value_stored`/
`wm_reg_copy`，加 `wm_mark_reachable` 的指令循环里三处值形式；`plan`、函数编号、块表、
编码一个字节没动），`tests/run.sh` **+106**，`tests/fixtures/s5f/*.c` 新增 **116** 行
（33+28+28+27）。**本片唯一越界**是 `module.c6`——可达性判定就在那里
（`wm_mark_reachable`），没有更小的合法落点；`src/x64/lift/`、`lower.c6`、`blocks.c6`、
`encode.c6` 一个字节没动。验证：全新 `51efc9f` + 23 片 → 本片零 offset/零 fuzz 应用 →
`diff -r src tests` 与施工树相同 → 构建出同一个二进制（`23,244,321 B / 64,937 符号`，
与施工树 `cmp` 逐字节相同）→ 静态 `42,203,967 B / sha 45e9b643…`、动态 `32,640,342 B /
sha 5eddb1cc…` 都不动。

**测量位置**：上面这些数字取自链位 `… + d3-s5g-cmov-width`（23 片）。之后
`d3-s4b2-fyl2xp1-singular` 落库成为第 24 片，本片在它**之后**干净应用（零 offset/零
fuzz），并在那个链位上重跑了闸：静态单模块 fixture 两个构建的产物 `cmp` 逐字节相同
（值命名在 `wm_nmod(img) <= 1` 就返回 NONE）、八个单测模块全 0 失败、405 applet 仍
405/405 逐字节相同（27.6 s）。`d3-s4b2-fyl2xp1-singular` 只动 `lower.c6` 的
`xb_fyl2xp1`，而这两个镜像里没有一条 `fyl2xp1`，所以 `plan`/`reachable`/产物三列不受
它影响。

**下一堵墙**：不再是 reason 4——客人跑完 `main`，退出码 **127** 并打出
`prog: applet not found`（`direct_host` 给的 `argv[0]` 是 `prog`）。原生同一个调用
（`ld-musl … busybox prog`）也是这一行 + 127，所以这是**行为对上了**、不是新墙：
剩下的墙在 applet 调度/argv 那一侧（`argv[0]` 得是一个真的 applet 名才跑得下去）。

### 4.3 S5c — loader 域数据种子（`libc+0xa4f08 ← libc+0xa4800`）

- **改哪些文件**：把 `tools/x64lang/patches/loader-seed-musl-dso-list.patch` 的
  四个 hunk 原样带过来——
  - 新增 `src/x64/link/seed.c6`（`link_seed_count`/`link_seed_row`，gate 是
    "模块名含 musl" + 两个偏移都在镜像内）；
  - `src/x64/link.c6` 在 `link/tls.c6` 之后 `#include "link/seed.c6"`；
  - `src/x64/lift/relocs.c6::lf_count_rows`（:133）+ `lf_collect_rows`（:155）
    末尾各加一段"种子按 (addr, value, width 8) 追加"。
  直出的 S3 引擎消费的就是 `Plan.reloc_rows`（`dispatch.c6:1038` 的
  `lf_count_rows`），所以**发射端零改动**——这是 S3 的红利，也是这条能独立
  落地的原因。
- **验收**
  - `--stats` 的 `relocs=` **1540 → 1541**（与 IR 侧同一函数；本轮只在 IR 侧
    的补丁头注释里有实测值，直出侧按共用函数推得，见 §6）。
  - 运行：`bad guest address 0x0 width 8`（G2，`__cstart` 的初始化器遍历读到
    种子）→ `guest trap at 0x100071ba reason 4`（实测）。
- **风险**：种子只对 musl 1.2 的偏移成立；别的 libc 不写伪造值（保持 0，由
  guest 自己的诊断报告）。IR 路径会同样多一行（`relocs` 1540→1541），与补丁
  既定事实一致。**不要**顺手在 wrapper 里把各模块的 DT_INIT 真跑一遍：直出的
  guest 自己会走初始化器遍历（libc+0x6acac），两边都跑就是执行两次。

### 4.3b S5c 实测（loader 域数据种子）

**落地形态**：`tools/x64lang/patches/d3-s5c-loader-seed.patch`（`patch -p1`，接在
§0 的十六张补丁之后），`src/x64/wasm/module.c6` **+325/−0**：一个文件、纯增量，
没有一行落在 `src/x64/lift/`、`lower.c6`、`blocks.c6`、`encode.c6`、`link/`、
`main.c6` 里。新增的十个函数都是本文件 `static` 的：`wm_seed_u32`、
`wm_seed_riprel`、`wm_seed_in_bss`、`wm_seed_raw_ok`、`wm_seed_published`、
`wm_seed_walks`、`wm_seed_array`、`wm_seed_is_musl`、`wm_seed_dso`、
`wm_body_loader_seed`；唯一被改的既有函数是 `wm_body_wrapper`（在
`wm_body_load_time` 之后多一句 `if (wm_nmod(img) > 1) try
wm_body_loader_seed(m, img, mem);`）。

**与 §4.3 字面写法的三处不同**（理由逐条）：

| §4.3 写的 | 实测怎么写 | 为什么 |
|---|---|---|
| 把 `loader-seed-musl-dso-list.patch` 的四个 hunk 原样带过来：新增 `src/x64/link/seed.c6` + 改 `src/x64/lift/relocs.c6` | 一个 hunk 也不带；种子在 `module.c6` 里**发一条 store** | `src/x64/lift/relocs.c6` 本轮属于别的施工者（§4.4 也要动它）；而且 `lf_collect_rows` 产出的是**链接器**的行，这个字是 loader 的 |
| `--stats` 的 `relocs= 1540 → 1541` | `relocs=1540` **不动**，产物 **+14 B** | 同上：种子不进 `Plan.reloc_rows`，计数自然不变。IR 侧那张补丁确实会到 1541，直出侧不需要借行表 |
| 种子用 `#define LK_SEED_MUSL_DSO_LIST 0xa4f08` / `..._ARRAY 0xa4800` 两个常量 | 两个偏移都**从镜像自己的字节里读**，本补丁里 `0xa4f08`/`0xa4800` 一次都没出现 | 任务约束：硬编码 libc 偏移只有"发射期从镜像读出"才可接受；而且读法能反过来证明这两个数就是镜像自己的语义（见下第 3 条） |

**怎么推出来的（读镜像，不是常量）**。musl 1.2 的 libc 里，这两个数各有唯一一处
"自己的代码在说它是什么"：

1. **槽**：`__cstart`（libc+0x4142b，`_start` 的 `lea __cstart(%rip),%rax;
   jmp *%rax` 的目标）第一步 `call libc+0x6acac`，而 0x6acac 里
   `mov rdi,0xa4f08(%rip)` **紧接一个 `call`**（`48 8b 3d d32 e8`）——把"待初始化
   dso 链表头"交给遍历函数（libc+0x37c20，它第一条就是 `mov (%r14),%rbx`）。
2. **它是 loader 写的**：同一镜像里还有 `mov 0xa4f08(%rip),%rax`（`48 89 05`），
   即 `__dls3` 末尾那次 publish。
3. **值**：紧邻处 `lea rax,0xa4800(%rip); cmp rdi,rax`（`48 8d 05 d32 48 39 c7`）——
   遍历返回后 libc 拿头和 `&builtin_dsos` 比，**不等就 `call free`**。也就是说值
   必须正好是 0xa4800，否则 guest 会对一个 loader 没分配过的地址调 `free()`
   （`poison` 一条走的就是这个分支）。

扫描规则（`wm_seed_dso`）：只在模块**可执行** `PT_LOAD` 的字节里找上面三条，并要求
①槽与值都落在某个可写段 **`p_filesz` 之后的零尾**（镜像文件里没有字节描述它，也没有
重定位行覆盖它）、②值 < 槽、③三条各只命中一次。命中 0 或 >1 → **不写**
（fail-closed）。gate 是 `e->type == ET_DYN` + `DT_SONAME` 含 `musl` + 上面的范围
检查，所以另一份 libc、静态镜像、没有 SONAME 的 DSO 都拿不到种子：指针保持 0，由
guest 自己的诊断报出来，与打补丁前一样。

**发出去的字节**（`wasm-dis` 的 `_start` 体；`i32.const 5816072` = 0x58bf08 =
module1 host 0x4e7000+0xa4f08，`i64.const 285886464` = 0x110a4800 = module1 guest
base 0x11000000+0xa4800）：

```
(i64.store
 (i32.const 5816072)
 (i64.const 285886464)
)
(call $8)
```

**现象：墙往前挪两格**（`node tests/direct_host.mjs <产物> --expect-exit 0`）

| 累计状态 | 产物 | 运行时诊断（精确） | 退出 |
|---|---|---|---|
| 十六张补丁（S5b 之后） | 9,615,015 B | `bad guest address 0x0000000000000000 width 8` | 134 |
| **+S5c** | **9,615,029 B（+14 B）** | **`guest trap at 0x0000000011041453 reason 4 (unknown control-flow target)`** | **132** |

`--stats` 其余行逐字不动：`funcs=1820 blocks=18970 instructions=76180 syscalls=453
reachable=1815 plan=1916 direct_insns=76180 unsupported_insns=0`、`coverage=83`、
`soft_mmu=1 windows=8 mem_pages=489 mem_bytes=32047104`、`data_bytes=1138378
dropped_code_bytes=319113 data_segments=660`、`modules=2 relocs=1540 copies=7 plts=7`。
**新墙是 `__cstart` 的 `call *%r12`**（libc+0x41453，`%r12` = `_start` 传进来的
`main`）：即 0x6acac 这次**正常返回了**（遍历走空表、`cmp` 保住了头），程序第一次
要"间接调用 busybox 的 `main`"。这不是 S5c 的墙（见末节第 1 条）。§4.3 里记的下一
堵墙 `0x100071ba` 与这里不同：那一条是 IR 侧/另一条树的实测，本链（含 D5 的
`data-carve`）实测落在 `0x11041453`；两处指的都是"过完种子之后的第一处 reason 4"，
本片以本树的实测为准。

**poison A/B（证明 guest 真的读了这一格）**：把发射值改成 `base+value+8`
（0x110a4808），同一条命令得到 `guest trap at 0x0000000011045a51 reason 5
(privileged instruction)`（132）——0x45a51 是 musl 的 `a_crash`（`hlt`），走的正是
上表第 3 条 `cmp rdi,rax; jne → call free()` 的分支：`free()` 判 `0x110a4808` 不是
堆指针就崩。**值只差 8 字节，程序就从"继续跑"变成"在 free 里崩"**，所以这一格确实
被 guest 读走并比较过，不是"少崩一次"。

> 为什么不能"跑完读宿主内存"来证：guest 自己在 libc+0x6acde 把这个头清零
> （`movq $0,0xa4f08(%rip)`，遍历之后的清理），trap 之后 dump 到的一定是 0，种子与
> 清零不可分辨。可分辨的是三条：产物里的那条 store、poison A/B 的分叉、以及墙的
> 位置（fault 从 `__init_ssp` 的 `%fs:0` 一路过到 `call *%r12`）。

**负验收 1：静态单模块逐字节不变**：`/tmp/bb/busybox --argv busybox,--list
--soft-mmu` → **42,202,113 B**、sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12
c087dbc82aa82077ee7cdd1549b7`，S5c 前后**同一 sha**；`soft_mmu=1 windows=7
mem_pages=484 mem_bytes=31719424`、`modules=1 relocs=0 copies=0 plts=0`、
`data_bytes=294227 dropped_code_bytes=840248 data_segments=264` 全部不变。机制上它是
恒等的：gate 是 `wm_nmod(img) > 1`，单模块程序一个字节都不发。

**负验收 2：S3 fixture 行为不变**：`/tmp/s5a/fix/fixmain --lib
/tmp/s5a/fix/libdso.so --soft-mmu` → 宿主 exit 7、stdout `42\n`，产物与 S5c 之前
`cmp` 相同（libdso.so 的 SONAME 不带 `musl`，gate 不放行）。

**S5a 的验收不回退**：`soft_mmu=1 windows=8 mem_pages=489 mem_bytes=32047104`
逐字相同（§4.1b 那一行），TLS 仍是第 8 行；`%fs:0` 自指针照旧先由 wrapper 写。

**单元测试**：`wasm/module` **186/0**、`lift` **512/0**、`link` **52/0**、
`decode` **129/0**、`elf` **20/0**、`wasm/blocks` 13/0、`wasm/lower` 4/0、
`wasm/encode` 4/0（S5c 没加测试；`wm_body_wrapper` 的既有断言一条都没改）。

**补丁本身**：全新 `51efc9f` 副本依次 `patch -p1` 十七张补丁全部干净（S5c 这张
零 offset/零 fuzz），`diff -r src` 与施工树完全相同，`sh build.sh` 通过
（22,571,811 B / 64,473 符号），新构建的二进制重出的动态产物 `cmp` 相同
（sha256 `241515bacf29356bd604ddb8b50ba39e628680de96e97556c51cb2305d03dd93`）、
静态产物 `cmp` 相同。

**硬编码假设（逐条，全部显式）**

1. **两个偏移都不是常量**：0xa4f08/0xa4800 在补丁里一次都不出现，发射期从镜像字节
   读出；产物里的 0x58bf08/0x110a4800 是"link 期 base + 镜像期偏移"，与
   `wm_body_load_time` 发一条重定位行同形。
2. **假设的是形状，不是数字**：`48 8b 3d d32 e8`（走 + 紧邻 call）、`48 89 05 d32`
   （publish）、`48 8d 05 d32 48 39 c7`（lea + cmp 保住头）三条，以及 ±64 字节的
   窗口（musl 1.2 实测 29 字节）。任一不成立 → 不写。这是**编译器形状依赖**：换
   编译器版本很可能拿不到种子，那时行为退回 S5b（同样的 `bad guest address 0x0`），
   不是写错值。
3. **假设 `DT_SONAME` 含 `musl`**：musl 的 libc/loader 都带这个名字，别的 libc 都不带；
   没有 SONAME 的镜像（busybox）直接跳过。
4. **假设两个数都在可写段 `p_filesz` 之后**：musl 1.2 的 `.bss` 就是这样。这既是范围
   检查也是语义检查——只有 loader 会写字这里。
5. **没假设 `.symtab`**：两份镜像都 stripped，扫描只用字节。
6. **没假设 IR 侧那张补丁会同步**：直出侧是发射的 store，IR 侧是
   `loader-seed-musl-dso-list.patch` 的行表，两边不共享代码。

**给 S5e/下一片留下的缺口（诚实清单）**

1. **新墙是 `call *%r12`（main）**：0x11041453，`%r12` 由 `_start` 传进 `__cstart`，
   值 = busybox 的 `main`；它今天不在发射集里 / 不可达，所以 reason 4。这条**不是
   S5c 能修的**：要么补一条"immediate 命名的入口"可达性（S5b 形状的姊妹），要么等
   S5d 把 `.data.rel.ro`/RELR 槽的入口命名进来（§4.4）。谁先落地谁推倒它。
2. **初始化器仍然一次都没跑**：直出一侧不解 DT_INIT，S5c 只是让遍历**不再崩**
   （空表 + `cmp` 保住头）。"谁跑、跑一次"仍是 S5e/D5 的决定。
3. **TCB 仍只写 `%fs:0`**：0x20/0x30/0x38/0x88/0xa8 全 0（§4.1b 清单不变）；
   `AT_BASE` 仍硬编码 0。
4. **405 applet 对拍这一轮没有重跑**：本片施工时这棵树是**与别的施工者共用**的
   （`build/parity/` 里的 guest 是 20:13 由 `/tmp/s5d/work/build/x64lang` 出的），而
   构建那个 guest 的 `tools/x64-docker-guest.mjs` 此刻正被改到一半（与 shared
   checkout 里的同名片 sha 不同，`node --check` 在本树报 `SyntaxError:
   Unexpected identifier 'carries'`，在 shared checkout 里则干净），`tools/**` 又不在
   本片的边界内。对拍的输入只有静态单模块产物，而它与 S5b 记录**逐字节相同**（同一
   sha，见负验收 1），所以结论与 S5b 那次的 `applets 405, cases 405, byte-identical
   405, mismatched 0, excluded 184` 相同；这里写"未重跑"，不是"复跑通过"。

### 4.4 S5d — 动态镜像的指针槽：发现期读 RELATIVE/RELR addend

- **改哪些文件**：`src/x64/lift/discover.c6::lf_seed_stripped_pointers`（:2055）。
  把"一个候选值"的三条去向拆成 `lf_seed_pointer_value(p, m, val, &changed)`：
  函数入口 → `lf_func_in` 去重后 `lf_add_func_sized`；在某个已提升函数内部 →
  `lf_add_extra_block`（数据表 case 标签）；否则落在 exec 段且不是 `.plt` →
  新增的 `lf_try_synth_seed`（本轮探针就是这一支）。ET_EXEC 分支保持"扫镜像字"；**新增 ET_DYN 分支**：遍历
  `e->relocs[]` 中 `type == LF_R_RELATIVE` 的行，用 `r->addend` 当 `val`
  （`R_X86_64_RELATIVE` 的运行时值 = `module_base + addend`，而 `lf_abs` 正好做
  这个换算；DT_RELR 在 `elf.c6::parse_relocs` 里已经展开成同样的行）。
  调用点 `src/x64/lift/plt.c6::lf_discover`（:554；:605 的
  `if (lf_symtab_stripped(m))` 之后）不变。
- **为什么发现期看不见这些槽**：`lf_seed_stripped_pointers` 的注释写着"Only
  ET_EXEC is scanned: a dynamic image's pointer slots are relocation addends"。
  两个门槛里**只有 ET_EXEC 这一条**在拦：三份 ELF 都没有 `.symtab`
  （`readelf -SW <elf> | grep -c '\.symtab'` = 0 / 0 / 0），所以
  `lf_symtab_stripped(m)` 恒真，动态对的调用只差 type 判断。
  实测规模：busybox **1058** 个 RELR 槽（其中 **1052** 在 `.data.rel.ro`
  `0xc2820`–`0xc5210`），libc **82** 个（`0xa1aa0`–`0xa23d0`）——`readelf -SW`
  拿到 `.relr.dyn` 的 offset/size，再按 gABI 位图手写解码；今天这 1140 个槽
  对发现期完全不可见。
- **验收**
  - `--stats`：`funcs 1921 → 4197`、`blocks 20029 → 59369`、`instructions
    80416 → 231740`、`reachable=plan=4192`、`unsupported_insns=0`（实测，探针树）。
  - 探针计数：`./build/x64lang … 2>&1 | grep -c 'PROBE synth seed'` → **390**
    （每个 synth 入口一条）。
  - 运行：`guest trap at 0x100071ba reason 4` 消失；新墙是
    `bad guest address 0x1e8dde8 width 8`（fault rip 恒为 `0x11065c8e`；
    `--argv busybox,echo,hello` 下是 `0x1e8dd18`，见 §6）。
  - 负验收：静态单模块产物 sha 仍 `94dce234…`（ET_EXEC 分支一字不动）。
- **风险**
  - 产物从 10.49 MB 级涨到 **34.34 MB** 级（390 个 synth seed 的代价）。要守住
    既有边界：`lf_has_abs`、`lf_exec_section_at`、`lf_plt_section` 三条检查和
    `LF_MAX_FUNCS_TOTAL` 都不放宽；`lf_add_extra_block` 只接受**精确指令地址**
    （`lf_mark_leaders` 只按解码边界匹配），sentinel/越界条目不会凭空造 block。
  - `lf_try_synth_seed` 会把"表里有、但边界没认出"的地址补成函数入口；这是
    S5d 想要的（applet 入口），但它**也会**把数据表里恰好落在 exec 段的值补成
    函数。S5d 的验收必须同时看 `unsupported_insns=0` 和"新墙比旧墙更远"，不能
    只看"没有 reason 4"。
  - 探针对 `wl_call_table` 的一次读取会被 `wl_flags_materialise` 覆盖
    （`TMP/TMP2/TMP3` 的归属见 lower.c6:4260 的注释），所以**不要**用它的
    `PROBE miss target` 下结论（本轮读到 0x71bd 是污染值）。

### 4.4b S5d 实测（ET_DYN 的相对重定位 addend 进发现期）

**落地形态**：`tools/x64lang/patches/d3-s5d-relative-reach.patch`（`patch -p1`，接在
§4.2b 的十六张补丁之后），**只动 `src/x64/lift/discover.c6`，+100/−27**。
`src/x64/elf.c6` 一个字节没动，`lower.c6` / `blocks.c6` / `encode.c6` / `module.c6`
也没动。三处与 §4.4 的字面写法不同，理由一并记下：

| §4.4 写的 | 实测怎么写 | 为什么 |
|---|---|---|
| "DT_RELR 在 `elf.c6::parse_relocs` 里已经展开成同样的行"，必要时改 `elf.c6` | **完全没改 `elf.c6`** | 主线里 `relr_decode`/`relr_emit`（elf.c6:1359–1423）已经把打包表解成 `type=R_X86_64_RELATIVE`、`addend` = 槽里文件值的行，`parse_relocs` 把它们接在 `.rela.dyn`/`.rela.plt` 之后；S5d 只读 `e->relocs[]`，没有第二个 RELR 解码器 |
| 三条去向拆成 `lf_seed_pointer_value(p,m,val,&changed)` | 同左，三段的判断一条没改，只把地址来源抽出去 | ET_EXEC 的逐字扫描与 ET_DYN 的 addend 现在走**同一个**分类函数，不会长出两套"什么算函数入口"的规则 |
| 新增 ET_DYN 分支遍历 `type == LF_R_RELATIVE` 的行 | 新函数 `lf_seed_relative_addends`：`e->nreloc` 全表过一遍，`r->addend <= 0` 先跳过 | 0／负 addend 指向镜像基址而不是指令；其余交给 `lf_has_abs`／`lf_exec_section_at`／`.plt` 三条既有护栏 |

**消耗的是什么、为什么整表喂进去是安全的**：两个镜像的 RELATIVE 行**全部**来自
`.relr.dyn`。实测（按 gABI 位图手写解码，命令见 C7）：busybox 25 个字 / **1058 个
槽**、libc 6 个字 / **82 个槽**；`.rela.dyn` 里一个 `R_X86_64_RELATIVE` 都没有
（busybox 378×`GLOB_DAT` + 7×`COPY`，libc 15×`GLOB_DAT`）。按槽的落点：busybox 1052
个在 `.data.rel.ro`（applet 表 `busybox+0xc4850` 就在这个段）、4 个在 `.data`、
`.init_array`/`.fini_array` 各 1。addend 的按行落点：`.text` **462**（去重后 **409**
个唯一地址）、`.rodata` **579**、`.data.rel.ro` 15、`.data`/`.bss` 各 1；libc 的 exec
addend 是 **12** 个唯一地址。`.rodata` 那 579 个是字符串、`.data`/`.bss` 那些是对象，
全过不了"落在 exec 段"这一关——这就是"整张表都不用先按段过滤"的依据，不是相信表里的
每个值都是函数。

**实测量（同一条 C4，默认 argv；探针对 = `/tmp/dynroot/bin/busybox` + 24 站点中和
libc，sha256 `d30843e0…`）**

| 项 | 十六张（无 S5d） | **+S5d（十七张）** |
|---|---|---|
| `plan=` / `reached=` / `emitted=` / `functions=` | `1916 / 1815 / 1916 / 1921` | **`4192 / 3860 / 4192 / 4197`** |
| `funcs=` / `blocks=` / `instructions=` | `1820 / 18970 / 76180` | **`3865 / 54774 / 211370`** |
| 产物 | `9,615,015 B` | **`30,368,501 B`（+20,753,486 B = +19.79 MiB）** |
| `data_bytes` / `dropped_code_bytes` / `data_segments` | `1138378 / 319113 / 660` | **`630170 / 827321 / 928`** |
| 窗口 / `relocs=` / `unsupported_insns=` | `windows=8 mem_pages=489 mem_bytes=32047104`、`1540`、`0` | **一字不变**（`relocs=1540`、`unsupported_insns=0`） |

（S5c 落地后同一棵树的产物是 **30,368,515 B**：+14 B 就是 §4.3b 那条 store，其余计数
逐字相同。上表按"十六张 vs 十七张"测，是为了把 S5d 自己的增量单独拿出来。）

**`--survey`（镜像对，前后；命令见 C3+C4）**

```
前: survey backend=direct plan=1916 reached=1815 emitted=1916 functions=1921 blocks=20029
    structured=1606 dispatcher=310 cfgs_irreducible=258 cfgs_indirect=39 refused=0
    instructions=80416 syscalls=503 blocks_model=20029 lifter_blocks=18113
    module=0 busybox plan=78 reached=34 / module=1 libc plan=1838 reached=1781
后: survey backend=direct plan=4192 reached=3860 emitted=4192 functions=4197 blocks=59369
    structured=3143 dispatcher=1049 cfgs_irreducible=673 cfgs_indirect=269 refused=0
    instructions=231740 syscalls=504 blocks_model=59369 lifter_blocks=55177
    module=0 busybox plan=2345 reached=2070 / module=1 libc plan=1847 reached=1790
```

`refused=0` 两头都是 0：390 个新入口**没有**一个是靠放宽解码换来的，`instructions`
的 +151,324 全部是新 body 的线性解码。

**390 是"直接 seed"，其余 1,886 是级联**（临时探针逐条打印计数，探针树未提交）：
`lf_seed_relative_addends` 直接登记 **390** 个 `sub_<addr>`（**busybox 382、libc 8**），
另记 **25** 个数据表 block 标签（全在 busybox）；`plan` 的 +2,276 里另外 **1,886** 个
是被这 390 个入口直接/间接调进来的函数。这个数与 §4.4 记的"390 个 synth seed"、
`plan 1916→4192` 完全对得上（本链有 D5，产物小 3.97 MB，但计划数是同一个）。

**每模块的代价不平均**（这一条决定 S5d 需不需要更窄的 gate）：

| 模块 | `plan=` | `reached=` | 直接 seed | 窗口 size |
|---|---|---|---|---|
| busybox | `78 → 2345`（**+2267**） | `34 → 2070`（+2036） | 382 | `0xc7000`（不变） |
| libc | `1838 → 1847`（**+9**） | `1781 → 1790`（+9） | 8 | `0xa6000`（不变） |

即 +20.75 MB **不是**每模块都摊：99.6% 的计划增量在 busybox 的指针表上，libc 只多 9 个
函数。所以 §4.4 担心的"要不要收窄到有 `.dynamic` 的模块"不需要额外 gate——**ET_DYN
就是那个 gate**：`.relr.dyn`/`.rela.dyn` 只有动态模块才有，静态单模块（ET_EXEC）连这条
路径都不进。

**D5 的 carve 规则仍然成立（必须点名的那一条）**："reachable 指令位图只意味着指令
字节"没有被破坏，但**有一批字节换了边**，数量如下：

| | 十六张 | +S5d | 差 |
|---|---|---|---|
| `dropped_code_bytes`（被指令覆盖、因此不进数据段的字节） | `319,113` | `827,321` | **+508,208** |
| `data_bytes`（真正发成数据段的镜像字节） | `1,138,378` | `630,170` | **−508,208** |
| `data_segments` | `660` | `928` | +268 |

这 +508,208 B 是**两个镜像的 exec 段字节**（`.init`+`.plt`+`.text`+`.fini` 合计
`626,124 + 355,819 = 981,943 B`），也就是 D5 以前当"数据"原样发出去、现在被新 body
的线性解码覆盖、因而**从数据段里消失**的字节；覆盖率从 32.5% 升到 84.2%。两个方向上
都没有越界：`lf_seed_pointer_value` 只在 `lf_exec_section_at != 0` 时才造 seed，
`lf_synth_bounds` 又用 `lf_section_end` + 下一个 `STT_FUNC` + `LF_SEED_CAP_*` 把每个
body 关在自己的 exec 段里，所以**没有**一个 `.data`/`.rodata`/`.bss` 字节被当成指令；
覆盖集只增不减（发现期只加函数、不删），**0 个**原来被覆盖的字节变成不覆盖。

**墙到底动没动（逐配置，不合并结论）**：本链**没有 S5c**，所以默认命令的墙一格没动；
把 S5c 的种子补丁打进 `/tmp` 的测量树（S5c 已由另一片落地，见 §4.3b）后才有 §3.4 的那
条 A/B。下表每一行都是同一条 C4（`--soft-mmu`，探针对）：

| 树 / 命令 | 运行时诊断 | 退出 |
|---|---|---|
| 十六张（无 S5c、无 S5d），C4 | `bad guest address 0x0000000000000000 width 8` | 134 |
| **十七张（+S5d）**，C4 | **`bad guest address 0x0000000000000000 width 8`** | **134（墙没动）** |
| 十六张 + S5c（`d3-s5c-loader-seed.patch`），C4 | `guest trap at 0x0000000011041453 reason 4` | 132 |
| **十七张 + S5c**，C4 | **`guest trap at 0x0000000011041453 reason 4`** | **132（墙没动）** |
| 十六张 + S5c，C4 + `--lift-all --argv busybox,echo,hello` | **`guest trap at 0x00000000100071ba reason 4`** | 132 |
| **十七张 + S5c**，同一命令 | **`bad guest address 0x0000000001e8dd18 width 8`** | **134（墙倒了一格）** |
| 十六张 + S5c，C4 + `--lift-all`（默认 argv） | `bad guest address 0x0000000001e8dde8 width 8` | 134 |
| **十七张 + S5c**，同一命令 | `bad guest address 0x0000000001e8dde8 width 8` | 134（墙没动） |

也就是说：**S5d 把 applet 表那座墙推倒了**（`0x100071ba` reason 4 →
`0x1e8dd18` 坏地址，与 §3.4 记的数字逐字相同），但只在"真的派发一个 applet"的配置下
看得见（`--argv busybox,echo,hello` + `--lift-all`）。三种"墙没动"各有明确原因：
**没有 S5c**（前两行，链上第一处还是 `0x0`）、**不带 `--lift-all`**（第三、四行，
计划里仍有 **332** 个函数 `4192−3860` 只被"值"命名、没有 body，busybox 的 `main`
（`_start` 用 `lea 0x600(%rip),%rdi` 装载、`__cstart` 用 `mov %rdi,%r12; call *%r12`
调用）就是第一个，`0x11041453` 正是 `__cstart+0x28` 的 `call *%r12`）、**默认 argv**
（最后两行，busybox 根本不碰 applet 表，先撞的是栈行那处 `0x1e8dde8`，那是 S5d 不拥有
的墙）。332 是 §4.2b 记的"101 个只被值命名"在同一棵树里长成的数，**不是 S5d 的回退**：
S5d 只增加计划，不减少发射。

**S5c 的两条路线（后来者会踩的坑，属于 S5c 不属 S5d）**：早先的 IR 侧补丁
`loader-seed-musl-dso-list.patch` 把种子行加在 `lf_count_rows`/`lf_collect_rows`
（IR 的 `@x64_reloc_*` 表），而直出后端建行走的是 `lf_plan_relocs`/`lf_plan_reloc_row`：
照那张补丁打，`relocs=` 会印 **1541** 而真正存进 `Plan.reloc_rows` 的仍是 **1540**，
guest 入口前 `libc+0xa4f08` 仍是 0（`--save-mem` 读 host `0x58bf08` 验证过），墙因此停在
`bad guest address 0x0`。本轮先在 `/tmp` 里补了那两行行表才测出 §3.4 的 A/B；S5c 最终
落地的 `d3-s5c-loader-seed.patch` 换了个走法（`module.c6` 里直接发一条 store，
`relocs=` 不动、产物 +14 B，见 §4.3b），上表最后四行是用**它**复测的，结果与临时树
逐字相同。记在这里只为记住一条边界：直出侧的行表是 `lf_plan_relocs`，不是
`lf_count_rows`。

**负验收（全部实测）**

1. **静态单模块逐字节不变**：`/tmp/bb/busybox --argv busybox,--list --soft-mmu` →
   **42,202,113 B**、sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa8207
   7ee7cdd1549b7`，`cmp` 与十六张的产物相同；`--survey` 的
   `plan=3932 reached=3916 emitted=3930 functions=3935` 与 `data_bytes=294227
   dropped_code_bytes=840248 data_segments=264` **逐字不变**，四项增量为 **0**；
   连 405 用的 `--lift-all` 静态产物（`build/parity/guest.wasm`，42,278,564 B /
   sha256 `b5caf69d…`）重建后也是同一个 sha。
2. **S3 fixture 行为不变**：`fixmain --lib libdso.so --soft-mmu` → **7,358 B（与
   十六张 `cmp` 相同）**、`modules=2 relocs=3 copies=0 plts=1`、宿主 **exit 7**、
   stdout `42\n`（`--expect-out` 逐字节）。
3. **单元测试**：`lift 512/0`、`wasm/module 186/0`、`link 52/0`、`decode 129/0`、
   `elf 20/0`（S5d 没加测试，也没有一条既有断言需要改）。
4. **405 applet parity**：`applets 405, cases 405, byte-identical 405, mismatched 0,
   excluded 184`（`X64LANG_BIN` 指本片构建）。
5. **全新副本**：干净 `51efc9f` → 十六张 + 本片共十七张 `-p1` 全干净（本片零 offset
   零 fuzz，只有一行 `patching file src/x64/lift/discover.c6`）→ `diff -r src` 与施工树
   完全相同 → `sh build.sh` 通过（22,555,315 B / 64,433 符号，与施工树同一个二进制
   sha256 `4cc6fb0c…`）→ 新二进制重出的静态产物 `cmp` 相同、动态产物 sha256
   `8d77bd0f2c3c243f3fdc680804ad2a484606944c69cf2b6f489e23b049347596` 与施工树**同一个
   sha**、`--survey` 与运行期诊断同字。

**风险与局限（诚实清单）**

1. **IR 路径会一起吃这颗药**：`lf_seed_stripped_pointers` 在 `lf_discover` 里，IR 链
   （`dispatch.c6::lift_program`）走同一个函数，所以任何 ET_DYN 模块的 IR 产物也会多
   这些 seed。本链的 IR 侧没有产物断言（`elf`/`lift`/`link` 单测全绿），真要收窄只能
   再给 `Prog` 一个"直出"标志；本片按 §4.4 的写法保持两边同构，并把这句写在这里。
2. **它不是"新墙比旧墙更远"的完整证据**：墙的推进只在 `--lift-all` + 派发 applet 的
   配置下可见；默认 argv 下先撞栈行墙，不带 `--lift-all` 时先撞 `call *%r12`。要让默认
   命令也越过 `0x11041453`，得先决定"只被值命名的计划函数要不要发射"——那是 §4.2b
   末段记的基线决定，不是 S5d 能顺手做的。
3. **332 个无 body 的计划函数是下一批 reason-4 候选**：本轮只看了墙的位置，没有逐条
   审计 390 个 seed 里有多少是"数据误判成函数"（`unsupported_insns=0` 与
   `refused=0` 只说明每个 body 都解码成功，不说明它真的是一条函数）。
4. **未测量**：4,192 个函数里 3,860 个有 body，逐函数的 `cand`/`skip` 分布没统计；
   IR 链上这张表对 `.ll` 体积的影响没测；`--wasm-case` 通道（§4.6）仍然没跑过。

**新墙与归属**：S5d 之后（在"S5c 已落地 + `--lift-all` + 派发 applet"的测量配置下）
墙移到 `bad guest address 0x1e8dd18`（默认 argv 是 `0x1e8dde8`，fault rip 恒
`0x11065c8e`，libc+0x65c8e 的 `push 0x20(%rsp)`）——正是 §6 第 1 行那处**没有归属的
栈行尾部**墙：形状是 `stack_host + 栈内偏移`，还没定位是谁把 host 偏移留在
`rsp+0x20`。它不属于 S5c（S5c 只补 `libc+0xa4f08` 一个字），也不属于 S5e 的 TCB
全字段/AT_BASE；要么单开一片（在 spill/reload 边界打桩），要么并进 S5e 作为"启动链
收口"的第二件事。S5e 仍按 §4.5 做 TCB `0x20/0x30/0x38/0x88/0xa8` 与 `AT_BASE`；
其中 `0xa8`（locale）是本轮之后第一个会再挡路的字段。

### 4.5 S5e — 启动参数：TCB 全字段、AT_BASE、以及验收通道

- **改哪些文件**
  - `src/x64/wasm/module.c6::wm_body_wrapper`：在 §1.2 的两条之后，按
    `__init_tp`（libc+0x4132a）逐条对偶写 TCB：`0x10/0x18 = TP`、
    `0x20 = *(libc+0xa4d90)`（这条在 bss 里：最后一段 LOAD 的 filesz 到
    `0xa2404` 为止，`0xa4d90` 在 memsz 尾部、文件是 0，也没有重定位覆盖它——
    所以写 **0**，与 loader 不填 sysinfo 一致）、`0x30 = 0`
    （主线程 tid；musl 只让 `pthread_kill`/`pthread_setname_np` 读它，单线程启动
    路径不读。要真 tid 就在 wrapper 里发一次 `set_tid_address`——宿主已实现
    nr 218，见 §6）、`0x38 = 2`、`0x88 = TP+0x88`、
    `0xa8 = libc_base + 0xa28b8`。每个偏移都是 musl 1.2 的布局，因此和 `seed.c6`
    一样 gate 在"模块名含 musl + 偏移在镜像内"。
  - `src/x64/wasm/module.c6::wm_initial_stack`（:1599）：`AT_BASE`（tag 7）从
    硬编码 0 改成"第一个非主模块的 base"（本 image 是 libc，`0x11000000`）。
    **不要**按 `PT_INTERP` 字符串匹配：本 image 的 `PT_INTERP` 是
    `/lib/ld-musl-x86_64.so.1`，而模块名是 `libc.musl-x86_64.so.1`（alpine 里两者
    是同一个文件的软链），名字对不上。`AT_ENTRY` 保持主模块 `e_entry`（"loader
    起程序"的语义下它就该是程序入口），`AT_PHDR` 保持主模块
    `image_base + phoff`。只在 `plan.nmod > 1` 时改，静态产物字节不变。
  - **不改** `web/x64-alpine/web/adapter.mjs`（§4.6）；验收里跑一次它的重写。
- **验收**
  - TCB 全字段：`%fs` 自指针 + `__init_ssp` canary + `td->locale` 之后，
    `--argv busybox,df,-h` 的 `bad guest address 0x0`（`#1 libc+0x16ec0
    mbsrtowcs`）不再出现。IR 链**也**卡在同一点（`docs/x64lang-dynamic-linking.md`
    §5.4 的 F1、§12.2），所以这条是"直出追平 IR"，不是"直出独有"。
  - AT_BASE：`--stats` 不变，但 guest 读 auxv 的 tag 7 从 0 变 `0x11000000`
    （用 `adapter.mjs` 的 `parseDirectBakedImage`（:370）读 rsp 处的 auxv 块复核）。
  - "烘 A 跑 B"：产物用 `--argv busybox,true` 烘，`--wasm-case` 的 spec 传
    `argv:["false"]` → 退出码 1 而不是 0（证明 `directProcessImage` 的重写生效，
    §4.6）。
- **风险**：AT_BASE 的改动只对动态程序生效（`nmod > 1`），否则静态产物变；
  TCB 的 `0x20`/`0xa8` 常量来自镜像，换 libc 版本要么命中要么整段跳过（同
  `seed.c6` 的 gate），不能猜。

### 4.5b S5e 实测（TCB 的其余字段、AT_BASE）

**落地形态**：`tools/x64lang/patches/d3-s5e-tcb-rest.patch`（`patch -p1`，接在 §4.4b 的
十八张补丁之后），**只动 `src/x64/wasm/module.c6`，+199/−2**。`lower.c6` / `blocks.c6` /
`encode.c6` / `lift/**` / `link/**` / `main.c6` 一个字节没动，也没有新增测试文件。

**一、先把"谁读"数清楚，再决定写什么**

§4.5 列了 `0x10/0x18/0x20/0x30/0x38/0x88/0xa8` 七个偏移加 AT_BASE。本节没有按计划
逐个写——**先对探针 libc 做了一次读点普查**：`objdump -d` 里 `%fs:0x0` 共 **89** 处，
其中 **75** 处在下一条到第 13 条之间真的解引用了自指针；把每处的第一次解引用按偏移
归类，得到下面这张表（脚本 `/tmp/s5e/audit.py`，输入 `/tmp/s5e/libc.dis`）：

| 偏移 | §4.5 要求 | 本 image 的读点 | 落地 |
|---|---|---|---|
| `0x10` prev | 写 TP | **0** 处（除 `__init_tp` 自己的 `movups` 存储，见下） | **不写** |
| `0x18` next | 写 TP | **2** 处 | **写 TP** |
| `0x20` sysinfo | 写 `*(libc+0xa4d90)` = 0 | **0 处读**，只有 1 处**写** | 不写（本来就 0） |
| `0x30` tid | 写 0 | 20 处读，**全是 32 位标量，没有一处解引用** | 不写（本来就 0） |
| `0x38` detach_state | 写 2 | **0** 处 | **不写** |
| `0x88` robust_list | 写 TP+0x88 | **0 处读**（只有 `__init_tp` 的写） | **不写** |
| `0xa8` locale | 写 `libc+0xa28b8` | **23** 处 | **写** |
| auxv `AT_BASE`(7) | 首个非主模块 base | `getauxval`、§4.5 的 loader 助手 | **写** |

逐条的指令级证据（地址都是 libc 内偏移，guest 地址 = `0x11000000 + 偏移`）：

```
0x18  next     0x2f7cb mov %fs:0x0,%rcx -> 0x2f7d9 mov 0x18(%rcx),%r13   (fork)
               0x43645 mov %fs:0x0,%r14 -> 0x43652 mov 0x18(%r14),%rdx   (membarrier)
0x20  sysinfo  0x3927f mov %fs:0x0,%rdx -> 0x39288 mov %rax,0x20(%rdx)   ← 写，不是读
0x28  canary   0x41523 mov %fs:0x0,%rax -> 0x4152c mov %rdx,0x28(%rax)   ← __init_ssp，S5a 之后就会跑
0x30  tid      0x3441b -> 0x34424 movslq 0x30(%rax),%rcx
               0x253a3 -> 0x253ac mov 0x30(%rax),%eax   （另有 18 处 cmp/mov 标量）
0x3c/0x40/0x41 取消/清理状态，20 余处，均不在启动路径上，且 §4.5 没列
0xa8  locale   0x16f34 -> 0x16f3d mov 0xa8(%rdx),%rdx          (mbsrtowcs)
               0x4089f -> 0x408a8 mov 0xa8(%rax),%rdx          (__ctype_get_mb_cur_max)
               ……共 23 处（dlopen/dladdr/strftime 一族同形）
0x08  dtv      0x25079 -> 0x25086 / 0x41491 -> 0x414a0 / 0x6536a -> 0x65376
```

`0x10`/`0x38`/`0x88` 的 0 处不是"没找到"，是普查覆盖了全部 89 个 `%fs:0x0` 点之后仍
为 0；`0x88` 唯一一次出现是 `__init_tp` 自己的 `lea 0x88(%rbx)` + `mov %rax,0x88(%rbx)`
（libc+0x4137f/0x41386），而内核要在 `set_robust_list(273)` 之后才会走它，两个镜像都
没发过这个系统调用。`0x20` 唯一一处是**写**：`__init_tp` 把 `__sysinfo` 全局
（libc+0xa4d90）抄进 TCB，而那个全局是 `.bss`、没有重定位覆盖、也没有 vDSO 可指，
值就是 0——**写它等于写 0，读它得到也是 0**，所以不写（少 28→14 字节，也就少一份
"我改过但没人看"的字节）。

**二、`0xa8` 的写值是从镜像字节里读出来的，不是常量**

`__init_tp`（libc+0x4132a）里那条 locale 存储的编码是 7 字节（`0xa8` 当 disp8 是负数，
汇编器只能取 disp32 形式）：

```
4136c: 48 8d 05 45 15 06 00   lea    0x61545(%rip),%rax   # a28b8 <optind+0x4dc>
41373: 66 0f 6f 0c 24         movdqa (%rsp),%xmm1
41378: 48 89 83 a8 00 00 00   mov    %rax,0xa8(%rbx)
```

所以补丁的做法是：在模块的 exec 字节里找 `48 8d 05`（`lea disp32(%rip),%rax`），向后
最多 32 字节扫那条 7 字节存储（**中间隔着 `movdqa`，不能写死偏移**——第一版写死
`i+7` 就漏掉了这一对，产物少了这两条存储，实测立刻暴露：TCB `+0xa8` 仍是 0），并且
要求 lea 的目标落在**非 exec 段**（`wm_tcb_target_is_data`）才算命中，命中的目标就是
`global_locale` 的地址，取出后加模块基址写进 TCB。命中不了就整段不写——和 `seed.c6`
同一条"要么对、要么一个字都不发"的规矩。

**三、`0x18` 写成 self 的理由**

`__init_tp` 用一条 `movups %xmm1,0x10(%rbx)` 把 prev/next 一起写成 self（`xmm1` 由
`movq %rdi,%xmm0` + `punpcklqdq` 得到，两条通道都是 rdi = TCB 基址）。读者只有 `next`
那半（fork 的线程表遍历、membarrier），所以只补 `0x18 = TP`：`prev` 一个读者都没有，
留下 0 是**已知的、被计过数的**状态，不是遗漏。

**四、AT_BASE**

`wm_layout` 里加一句（`WMem.at_base`，模块 1 存在才取基址）：

```c
Elf *interp = wm_nmod(img) > 1 ? wm_mod_elf(img, 1) : 0;
mem->at_base = interp != 0 ? wm_mod_base(img, 1) : 0;
```

`wm_initial_stack` 的 tag 7 从硬编码 0 改成 `mem->at_base`。单模块构建 `at_base` 恒 0，
所以**静态产物的栈数据一个字都不变**（下表的 sha 就是这条的证据）。没有按
`PT_INTERP` 字符串匹配——§4.5 已经说明本 image 的 `PT_INTERP`
（`/lib/ld-musl-x86_64.so.1`）和模块名（`libc.musl-x86_64.so.1`）对不上。

**五、实测量（探针对 = `/tmp/dynroot/bin/busybox` + 24 站点中和 libc，sha256
`d30843e0…`）**

| 产物 | 十八张（无 S5e） | **+S5e（十九张）** |
|---|---|---|
| 静态（`--argv busybox,--list`） | `42,202,113 B` / `fb2f5fa3…` | **同尺寸同 sha** |
| 动态，默认 argv | `30,368,515 B` | **`30,368,543 B`（+28）** |
| 动态，`--lift-all` + `echo,hello` | `32,920,211 B` | **`32,920,239 B`（+28）** |

`--stats` 除 `bytes=` 之外逐字相同（`windows=8 mem_pages=489 mem_bytes=32047104`、
`relocs=1540`、`unsupported_insns=0`、`plan=4192 reached=3860`）。

**六、TCB 与 auxv 的前后转储**（`/tmp/s5e/poison_host.mjs` 的 `dumpTcbAux`，两种构建
各跑一次默认 argv 产物）

```
前: TCB @host 0x58d000 +0=0x20000000 +8=0x0 +10=0x0 +18=0x0 +20=0x0 +28=0x9e3779b97f4a0015
                     +30=0x0 +34=0x0 +38=0x0 +40=0x0 +80=0x0 +88=0x0 +98=0x0 +a8=0x0
    auxv 3=0x40 4=0x38 5=0xc 6=0x1000 **7=0x0** 9=0x6ed1 17=0x64 23=0x0 25=0x318 31=0x300
后: TCB @host 0x58d000 +0=0x20000000 +8=0x0 +10=0x0 +18=0x20000000 +20=0x0 +28=0x9e3779b97f4a0015
                     +30=0x0 +34=0x0 +38=0x0 +40=0x0 +80=0x0 +88=0x0 +98=0x0 +a8=0x110a28b8
    auxv 3=0x40 4=0x38 5=0xc 6=0x1000 **7=0x11000000** 9=0x6ed1 17=0x64 23=0x0 25=0x318 31=0x300
```

`+0`（S5a 自指针）与 `+0x28`（`__init_ssp` 的 canary，`0x9e3779b97f4a0015` 由
AT_RANDOM 种子派生）前后**同一个值**，这就是"没回退 S5a/S5c"的直接证据；`+0x18` 与
`+0xa8` 是这一片补上的两个字；其余仍为 0，与第一节的表一致。

**七、毒化探针：为什么"这个 image 不读那些字段"这句话能成立**

把 TCB 的 13 个偏移（`0x0/0x8/0x10/0x18/0x20/0x28/0x30/0x34/0x38/0x3c/0x80/0x88/0xa8`）
在 wrapper 之后全部改写成 `0xcabafeee`，两种构建各跑一遍：**墙一字不动**（默认
`0x11041453`、`--lift-all` `0x1e8dd18`），TCB 里也没有任何 host 偏移漏进 GPR spill
被读出来。也就是说在到达当前墙之前，这个 image 只解引用过 `TCB+0x0`——S5e 补的两个
字段是"给墙之后的读者把值备好"，本轮**不推进墙**，也不假装推进。

**八、验收**

- 静态产物：`42,202,113 B` / sha256 `fb2f5fa33b1fd79e0e181c15371109a57f12c087dbc82aa82077ee7cdd1549b7`
  ——与 §4.1b/§4.4b 同一个 sha。
- C6 单测（每模块一个进程）：`wasm/module 186`、`lift 512`、`link 52`、`decode 129`、
  `elf 20`、`wasm/blocks 13`、`wasm/lower 4`、`wasm/encode 4`，**0 failure**。
- 405 applet parity：用新二进制重出 parity guest（`tools/x64-docker-guest.mjs
  busybox:1.36.1-uclibc --backend direct`，`--argv sh`）→ `42,278,564 B` / sha256
  `b5caf69d74b617d1aeeaa1ef5d78e50e6c9e2948401974c96528c42b96c9b7f6`，与 S5d 的产物
  **同一个 sha**（S5e 的字节全在 `nmod > 1` 里）；再跑 `tools/parity/all-applets.mjs`：
  `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`。
- S5a/S5c 不变量：TCB `+0 = 0x20000000`、canary `+0x28 = 0x9e3779b97f4a0015`、
  `soft_mmu` 仍报 `windows=8`（含 TLS 行 `0x20000000`，size `0x100000`）。

**九、没做的事（诚实清单）**

1. `0x08` dtv 不写：三个读者都在 dlopen/dladdr/`__tls_get_addr` 一路上，但 dtv 指向
   "TLS 块地址表"，而两个 ELF 都**没有 PT_TLS**，没有可指的东西；写了就是编一个。
2. `0x30` tid 仍是 0：读者全是标量比较，0 不会崩；要真 tid 得在 wrapper 里发一次
   `set_tid_address`（宿主已实现 nr 218），那会改掉每个动态产物的系统调用流，是另一个
   决定，不在本片。
3. `0x10`/`0x38`/`0x88` 不写（0 读点，见第一节）。
4. `AT_ENTRY`/`AT_PHDR` 仍是 ELF 内偏移（`0x6ed1`/`0x40`），`AT_BASE` 是 guest 基址
   （`0x11000000`）——§4.5 明确要求前两者保持原样，本片没动；三者语义不一致这件事
   记在这里，等真有读者混用时再统一。
5. `at_base` 取"模块 1"，依赖 `link` 的既有约定（主模块 `0`、其余按下标、解释器在前）；
   本 image 的模块 1 就是 libc，所以对得上，但没有做"哪个模块是解释器"的判定。
6. TCB 写点的 gate 是"模块名含 musl + 字节对命中 + 目标落在非 exec 段"。换一个 libc
   版本，命中即写、不命中整段跳过（0 字节），这也是设计：**宁可少写，不可乱写**。

**新墙与归属**：本片前后墙**同一行**——默认 argv 仍是
`guest trap at 0x0000000011041453 reason 4`（`__cstart+0x28` 的 `call *%r12`，
`r12 = 0x10007505` = busybox `main`，而它还没有 body：`plan=4192` 里 `3860` 个有体），
`--lift-all --argv busybox,echo,hello` 仍是 `bad guest address 0x0000000001e8dd18`
（§4.4b 记的栈行尾部，fault rip 恒 `0x11065c8e`）。两处都不是 TCB 字段：前者归
§4.2b 末段"只被值命名的计划函数要不要发射"这个基线决定，后者归 §6 第 1 行那处没有
归属的栈行尾部。S5e 之后 TCB 侧**没有已知的读点缺值**了——下一个再被 `%fs:` 挡住的
读者，在本 census 里不存在。

### 4.6 `--argv` 与烘焙模型：镜像的 busybox 需要运行时 argv

**证据 1：`_start` 从栈上取 argv。** busybox 的 entry `0x6ed1`
（`objdump -d --start-address=0x6ed1 --stop-address=0x6f0a`）：

```
6ed1 xor  %rbp,%rbp
6ed4 mov  %rsp,%rdi           ; rdi = &argc（对齐之前）
6ed7 lea  0xbe332(%rip),%rsi  ; # c5210（下一句就被 esi 覆盖，实际是死存）
6ede and  $0xfffffffffffffff0,%rsp
6ee2 call 6ee7                ; 把下一句的地址压栈当伪返回地址，控制流不变
6ee7 mov  (%rdi),%esi         ; rsi = argc
6ee9 lea  0x8(%rdi),%rdx      ; rdx = argv
6eed lea  0x982d5(%rip),%r8   ; # 9f1c9 = _fini
6ef4 xor  %r9d,%r9d           ; rtld_fini = 0
6ef7 lea  -0xefe(%rip),%rcx   ; # 0x6000 = _init
6efe lea  0x600(%rip),%rdi    ; # 0x7505 = main
6f05 jmp  6020                ; __libc_start_main@plt
```

所以 guest 要的 argv **不是**某个 import 的返回值，而是 loader 放在初始栈上的
`[argc][argv…][NULL][envp…][NULL][auxv…]`。

**证据 2：直出的烘焙栈就是那个块。** `wm_initial_stack` 把
`[argc][argv][envp][auxv]` 写进 stack 行的 host 偏移，`rsp = mem->stack_top`；
`--argv busybox,echo,hello` 时 `_start` 的 `mov (%rdi),%esi` 读到 3、`%rdx` 指向
三个指针。本会话用 `--argv` 走到 applet 派发（§3.4 的 0x71ba）——**烘焙模型可用**，
它和 loader 的模型是同一个块，不是近似。

**证据 3：运行时改写通道已经存在，不在发射器里。**
`web/x64-alpine/web/adapter.mjs` 的 `directProcessImage`（:310）用窗口表算出
scratch 行（kind 0）的 guest base 与 stack 行（最大的 kind 2）的顶端，按发射器的
常量重写整块：`DIRECT_ARGV_BASE=0x200`（`W_ARGV_BASE`）、
`DIRECT_STACK_BIAS=0x100`（`W_STACK_TOP_BIAS`）、`DIRECT_XMM_BASE=0x800`
（`W_XMM_BASE`）、`DIRECT_AT_RANDOM=0x9e3779b97f4a7c15`（`W_AT_RANDOM_SEED`），
只重指 AT_RANDOM（挪到新字符串后面）和 AT_EXECFN（argv[0]），别的 auxv 原样；
`parseDirectBakedImage` 是它的读者，两边由 `tools/x64lang-parity.test.mjs` 对拍。

**结论（S5 的立场）**：

1. **不改烘焙**：S5 的发射器仍然烘一份 argv 进镜像，`--argv` 的语义不变。四条
   验收命令可以共用**一个**产物——`--wasm-case` 的 spec 传哪条 argv，
   `directProcessImage` 就重写成哪条（§5.1 走这条）；烘进镜像的那份只是
   `--stats`/`direct_host.mjs` 的默认值。
2. **运行时 argv 的边界由两块决定**：
   - **字符串**在 scratch 行（kind 0）里，`DIRECT_ARGV_BASE=0x200` 起、到
     `DIRECT_XMM_BASE=0x800` 为止；越界时 `directProcessImage` 直接抛
     "argv/envp strings need N B at scratch offset 0x200, which reaches the XMM
     spill block at 0x800"。这是硬边界，S5 不改它。
   - **指针块**从 rsp 往**上**长，而发射器只在 rsp 之上留了
     `W_STACK_TOP_BIAS=0x100`。adapter 不要求它塞得下：`directStackRowGrowth`
     （adapter.mjs:427）算出超出量、只把**栈行**（最大的 kind-2 行）按 8 字节
     对齐拉长，并把新 size 写回窗口表；超出声明内存才抛
     "the process image is N B at rsp, past the stack row"。所以栈行上限是
     模块声明的线性内存，不是 0x100。
   - **S5a 加 TLS 行会让"最大 kind-2 行 = 栈行"这个启发式变脆**：
     `parseDirectBakedImage` 和 `directStackRowGrowth` 都按"最大的 kind 2"选
     栈行。今天 kind 2 有三行（rt 0x10000、TLS 0x100000、stack 0x801000），
     stack 仍最大；若将来 stack 行小于 `TLS_SIZE`（1 MiB），两者都会选到 TLS
     行。最小修法（不属于 S5）：给 stack 行单独的 kind，或按 `soft->stack_base`
     匹配——两种都不改 ABI。
3. **不做"运行时 argv 进 wasm import"**：直出模块的 import 表是 ABI（三个符号），
   加第四个会同时改所有 host；而窗口表已经把需要的信息全给了 host。

## 5. S5 验收：四条命令与"与 Docker 逐字节一致"的定义

### 5.1 定义

**逐字节一致** = 同一 argv、同一 envp、同一 stdin、同一 rootfs 下，
**stdout 与 stderr 按写顺序合并**的字节流完全相同，且**退出码（低 8 位）**相同。
不使用任何归一化；唯一的例外必须写在 §5.3 并带理由（沿用
`tools/parity/all-applets.mjs` 的 `NORMALIZERS` 规则：用归一化的 case 必须带
`reason`）。

- **native 侧**：`docker run --rm --network none --hostname alpine
  alpine:3.22 /bin/busybox <argv…>`（`--hostname alpine` 是为了让 `-n` 可确定；
  env 用 `adapter.mjs` 的 `DEFAULT_ENVP` 恰好两条：`PATH=/bin:/sbin:/usr/bin:
  /usr/sbin`、`ENV=/etc/profile.d/c6os-curl.sh`——native 侧照抄这两条，多一条
  少一条都可能改输出）。
- **wasm 侧**：`node tools/parity/all-applets.mjs --wasm-case <spec.json>`，
  spec 里 `guest` = 直出产物、`argv` = `<argv…>`（argv[0] 由 adapter 补成
  `/bin/busybox`，所以 native 侧也用 `/bin/busybox` 起）、`firmware` = 同一
  alpine:3.22 rootfs 打出的容器、`tree`/`stdin`/`epochMs` 按 harness 的字段。
  **四条命令共用同一个产物**：`directProcessImage` 用 spec 的 argv/envp 重写烘进
  去的那一块（§4.6），不按命令重烘，命令行只占 scratch 的 0x200–0x800。
- **不用 `tests/direct_host.mjs` 做这四条**：它是最小宿主，只实现
  `read/write/mmap/mprotect/munmap/brk/rt_sig*/ioctl/exit*/arch_prctl/getpid/
  getppid/gettid/dup/dup2/close/uname/getuid/geteuid/getgid/getegid/sigaltstack/
  set_tid_address/set_robust_list/getcwd/prlimit64/rseq`，**没有 `openat`/
  `newfstatat`/`getdents64`**，其余走 `default: throw new Error('unsupported
  syscall N')`；`--wasm-case` 才是带 VFS/TTY 的那条通道。

### 5.2 四条命令

| # | guest argv | native | 判定 | 依赖 |
|---|---|---|---|---|
| 1 | `ls /` | `docker run … alpine:3.22 /bin/busybox ls /` | 合并流逐字节 + exit 0 | S5a–S5d + `openat/getdents64/write` 通道；rootfs 是同一 alpine:3.22 |
| 2 | `cat /etc/os-release` | 同形，`cat /etc/os-release` | 逐字节 + exit 0 | S5a–S5d + `openat/read/close/write` |
| 3 | `uname -a` | 同形，`uname -a` | **按字段**：除 `nodename/release/version` 外逐字节 + exit 0（§5.3） | S5a–S5d + `uname` |
| 4 | `busybox --list` | 同形，`busybox --list` | 逐字节 + exit 0；行数必须等于 native（镜像自己的 busybox，同一 ELF） | S5a–S5d（applet 表必须真被命名，§4.4） |

前置条件表（按切片）：

| 命令 | 至少要有的切片 | 今天的状态 |
|---|---|---|
| 四条全部 | S5a、S5b、S5c、S5d | 都在这一处之前（§6 第 1 行）——`echo hello` 都过不了 |
| `busybox --list`、`ls /` | 还要求 S5d 的 390 个指针表入口全对（`unsupported_insns=0` 不等于跑得通） | 未验 |
| `cat /etc/os-release`、`uname -a` | 还要求 S5e 的 `td->locale`（`cat`/`uname` 走 `printf` 的宽字符路径时才会碰到；未测到那一步） | 未验 |

### 5.3 排除项（每条都要写明理由）

1. **`uname -a` 的 `nodename`/`release`/`version` 三个字段**：容器 runtime 注入
   的是宿主的 hostname/kernel release/version，c6os 的 utsname 与它不同源；把
   wasm 侧设成宿主值等于把"可比性"建在宿主上。判定改为"按空白切字段后，除这三
   个字段外逐字节相同 + exit code 相同"。这也正是现有 corpus 只用 `uname -s`
   的原因。
2. **`ls /` 的时间/大小列**：本条不涉及（`ls /` 默认不打印 `-l`）；若以后加
   `-l`，`total N` 属于分配块记账，按 harness 已有的 `ls -l` 归一化处理，不进
   S5。
3. **`/` 的内容**：wasm 侧 firmware 必须由**同一 alpine:3.22 rootfs**打出，否则
   `ls /` 比的是两个文件系统。这一条不是归一化，是前置条件；不满足就是 FAILED，
   不是 SKIP。

### 5.3.2 df -h 的列

§5.3 第 1 条在代码里叫 §5.3.1（`tools/x64lang/s5-four-commands.mjs` 的
`EXCLUSIONS`，判定行 `PASS via §5.3.1`）；本节是 §5.6.8 第 5 点要求的第 2 条，
代码里叫 **§5.3.2**。实现：`tools/x64lang/s5-df-columns.mjs`（闸门）+
`tools/x64lang/s5-df-columns.test.mjs`（纯 Node，已进 `check-node-suites` 的
`df-columns` 行）。闸门**不重写**判定通道：它用两条 `--argv`（`df -h`、
`cat /proc/mounts`）驱动 `s5-four-commands.mjs`，只对那一次捕获到的字节补上本节
的比较——没有第二次 boot、没有第二次 docker。

**`df` 到底读什么**（在 guest 里实测，不是猜）。busybox 1.37 的 `df`（无参数）
用 getmntent(3) 顺序读 `/proc/mounts`，跳过 `mnt_type == "rootfs"` 的行（与
util-linux 一致），对留下的每一行各做一次 statfs(2)。guest 的 `/proc/mounts` 是
运行时合成的 procfs（`web/x64-alpine/web/procfs.mjs` 的 `mountsText()`），今天
只有一行 `rootfs / rootfs rw,relatime 0 0`（32 B）。于是 df 跳过它、
**statfs(2) 调用 0 次**、只打印 67 B 表头；那一次 boot 在 adapter 里的 profile 是
`{writev:1, write:2, open:1, fstat:3, read:2, close:1, exit_group:1}`——一次 open、
两次 read（32 B 读完再 EOF），没有 getdents64、没有 statfs。同一个通道加一条
非 `rootfs` 的行（host 目录挂载就是这么加的），profile 立刻出现 `statfs:1`，并打出
真行 `12.3M 6.2M 6.2M 50% /`：statfs 与 `-h` 的格式化都是通的，被过滤掉的只有挂载
表那一项。

**guest 今天答什么**。`busybox df -h` → 67 B，正好是 native 的 67 B 表头
（`Filesystem … Mounted on\n`），0 行；`busybox df -h /` 甚至 rc=1
`df: /: can't find mount point`——显式路径也要先在挂载表里找到 `/`，而 `rootfs`
行被跳过。这不是缺一块实现：c6os 的 `/` 确实是没有块设备的镜像文件系统，procfs
报 `rootfs` 是诚实的，df 跳过 dummy `rootfs` 也是对的。

**为什么不能逐字节**。native 侧是 `docker run --rm … alpine:3.22 /bin/busybox df -h`：
它的 65 行是**容器的挂载命名空间**——docker 的 `/` overlay 建在宿主盘上（本机
110.0G/88.6G），host 的 tmpfs，daemon 的三个 bind mount，还带出宿主自己的
systemd/udev 行，行数随宿主变。每行 Size/Used/Available/Use% 是那个挂载的
statfs(2)。要字节相同就得让 guest 知道 110.0G、31.3G、`/dev/nvme0n1p3` 这些它
无法知道的值，那是造数据，所以不做。

**比什么、排除什么**（`DF_EXCLUSION`：每次运行原样打印，也写进 `--json`）。

| 字段 | 处理 | 理由 |
|---|---|---|
| 表头整条（含换行 67 B） | **逐字节比** | 这是 `-h` 这个决定的字节：没有 `-h` 的 busybox 打 usage、writev 丢了打 0 B，都在这条 FAIL |
| exit code（低 8 位） | 比 | §5.1 |
| wasm 行 × guest 自己的 `/proc/mounts` | 比（只在本腿内，不跨腿） | 挂载点必须在表里、Filesystem 必须等于该行声明的 device；**没有挂载背书的行是 FAIL，不是被豁免** |
| `Filesystem`、`Size`、`Used`、`Available`、`Use%` 的值 | **排除** | 容器挂载命名空间 + 各挂载的 statfs(2)（见上），guest 不知道 |
| 行集合（行数与顺序） | **排除** | 同上；本机 65 行，换一台宿主行数就变 |

判定行永远是 **`PASS via §5.3.2: …`**，不会是裸 `PASS`；字节真的一样时才打印
`PASS: the merged bytes are identical — no exclusion was needed`（`viaExclusion`
记在 JSON 里）。

**前后判定行**。before 是 `s5-four-commands.mjs` 的原始字节行（今天仍是它：显式
`--argv` 行按设计只有 `compare: 'bytes'`，不会继承 §5.3.2 的列定义）：

```
1  df -h   FAIL   67 B   0   first difference at byte 67; lengths 6023 B (native) vs 67 B (wasm); native @67: 20 4d 6f 75 6e 74 65 64 20 6f 6e 0a 6f 76 65 72 6c 61 79 | wasm @67: 20 4d 6f 75 6e 74 65 64 20 6f 6e 0a
```

after 是同一份字节上的 §5.3.2 判定：

```
ok   header                67 B identical (line + newline): "Filesystem                Size      Used Available Use% Mounted on"
ok   header-labels         Filesystem | Size | Used | Available | Use% Mounted on on both legs
ok   native-shape          65 row(s), every one six -h columns, one for /
ok   guest-row-provenance  0 row(s) — …; the guest's /proc/mounts declares 1 mount(s): rootfs / rootfs
raw merged bytes: FAIL — the value columns are the runtime's statfs, not a lift result
verdict: PASS via §5.3.2: the header is identical and every difference is in the excluded columns
```

**负例**（`--self-test` 的 12 组合成对，每条只差一处；这几条是"不许豁免"）：
`/data` 行没有挂载背书 → FAIL；Filesystem 与 device 不等 → FAIL；5 列行 → FAIL；
usage 文本 → FAIL；0 B → FAIL；表头差一字节 → FAIL；`-P` 表头
（`1024-blocks`/`Capacity`）→ FAIL；native 0 行 → FAIL；native 缺 `/` 行 → FAIL；
exit code 不同 → FAIL。正例：今天这份形状（65 行 vs 67 B 表头）→ PASS via §5.3.2；
guest 打出一行且被自己的挂载表背书 → PASS via §5.3.2；字节完全相同 → 裸 `PASS`。

```
node tools/x64lang/s5-df-columns.mjs --self-test
node tools/x64lang/s5-df-columns.mjs --guest <wasm> [--firmware <c6img>] [--image alpine:3.22] [--json <file>]
node tools/ci/run-node-suites.mjs --only df-columns
```

退出码：0 PASS（可能带 §5.3.2）、1 FAIL/BLOCKED（guest 没跑起来是 BLOCKED，不是
字节差）、2 用法/环境错误。**边界**：这是"表头与形状过了、数值列不做假"的证书，
不是"df 能逐字节复现容器"的证书；将来 guest 把 `/` 报成非 `rootfs` 类型或挂上
host 目录时，df 会打出真行，闸门按"行必须被自己的挂载表背书"继续判，不需要改。

### 5.4 负验收（防"为了过四条命令把别处弄坏"）

| 守卫 | 断言 |
|---|---|
| 静态单模块 | `<静态 busybox ELF> --argv busybox,--list --soft-mmu` → 43,040,452 B、sha256 `94dce234…e15f7f`（S5a–S5e 全程不变） |
| S3 fixture | `fixmain --lib libdso.so --soft-mmu` → exit 7、stdout `42\n`（字节可变，行为不可变） |
| 冻结 stats 行 | `tests/run.sh` 的 `$` 锚定正则不因 S5 改字段 |
| IR 路径 | S5 的改动要么在 `src/x64/wasm/`（直出独有），要么在 `link/`/`lift/` 但 gate 在直出的 `run_direct` 或"模块名含 musl"；`dispatch.c6` 的两处 `set_force_tcb` 不搬 |

### 5.5 判定通道（已可运行）

§5.1 的"合并流逐字节 + 退出码低 8 位"现在有一个可执行的入口：
`tools/x64lang/s5-four-commands.mjs`（纯 Node ESM、无依赖、无网络、不重建任何产物）。
它今天**两绿两红**，红的那半边每个 case 只打印一行：

| 腿 | 今日 | 怎么跑 |
|---|---|---|
| native 腿（四条 docker 命令，真字节、真退出码） | 绿 4/4 | `--native-only` |
| 自测（22 组合成对 + 23 条结构断言：6 条 rootfs 先决条件、4 条 `/2` store、5 条 blocker 分类） | 绿 45/45 | `--self-test` |
| wasm 腿（镜像自己的动态 busybox） | 红：`BLOCKED`，一行 blocker **从 trap 文本里读出来**（今天是 TCB 的 `bad guest address 0x0 width 0x8`，§3.3；x87 那面墙已挪到 `fscale`，一行也只报 lifter 自己给的地址/字节） | 整跑不带 `--guest`，或 S5 之后带真实产物 |
| 静态 busybox 产物（`build/parity/guest.wasm`、`/tmp/b0.wasm`） | 2/4 绿、2/4 红（原因见下，不是闸门的问题） | `--guest build/parity/guest.wasm` |

```
node tools/x64lang/s5-four-commands.mjs --self-test
node tools/x64lang/s5-four-commands.mjs --native-only
node tools/x64lang/s5-four-commands.mjs --firmware <c6img>            # 只跑 rootfs 先决条件（/1 或 /2 都收）
node tools/x64lang/s5-four-commands.mjs --guest <wasm> [--firmware <c6img>] [--json <file>]
node tools/x64lang/s5-four-commands.mjs --dry-run [--json <file>]
```

退出码：0 四案全过；1 有 FAIL 或 BLOCKED（今天整跑就是 1）；2 用法/环境错误
（没有 docker、没有可用镜像、没有内核 wasm）。`--dry-run` 不碰 docker 也不碰 guest。
`--firmware` 单独给就只做先决条件对拍（不启动 guest）；rootfs 不对是 **FAIL**
（§5.3.3），guest 跑不动是 **BLOCKED**，两种结论不混。

**判定内核**。`judge()` 是两侧与 `--self-test` 共用的唯一比较函数，产出三个 check：
`exit-code`（低 8 位）、`merged-write-order`（**按写顺序**拼接后的字节，不是 per-fd
拼接）、以及仅 `uname -a` 有的 `uname-fields`。capture 是 `[{fd, bytes}…]` 的写序
列表：真实两侧都只有一个 `merged` 块（容器内 `2>&1`、guest 控制台单通道），而自测用
fd 1/2 打标签的合成对来钉住"per-fd 字节相同、交错顺序不同 → FAIL"这条规则。

**自测**。22 组合成对，每对都标明它练的是哪条规则，并在构造时就断言自己确实只差那
一处：四条命令 × {identical→PASS、stdout 一字节→FAIL、stderr 一字节→FAIL、写序
交换→FAIL、退出码→FAIL} = 20，加 `uname -a` 的两条（三个排除字段不同而其余相同
→PASS；非排除字段 `machine` 差一字节→FAIL）。另有 23 条结构断言：
"写序交换对的 per-fd 字节完全相同"4 条、四条命令的定义 4 条、rootfs 先决条件 6 条
（同一 rootfs→OK、只有注入项不同→OK 且四条都记为 waived、顶层缺目录→拒、
os-release 不同→拒、busybox 不同→拒、每条 ignored 都带理由）、blocker 分类 5 条、
`/2` 的 store 4 条（见下），合计 45/45。不需要任何 guest、docker 或工具链
（`/2` 那 4 条只 import `image-firmware.mjs` 与 `adapter.mjs` 的纯函数）。

**fd 类型也是前置条件（对 §5.1 的一处必要补充）**。guest 的 fd 1/2 是**终端**：
adapter 把 tty 装在 console 上、内核 `wasm_syscall.c6` 的 `g_obj_kind[2..3]=OBJ_TTY`
让 `TCGETS` 成功，WindowSize 是 80×24；而 alpine 的 busybox 在终端上会给 `ls /` 上色
并**分栏**（实测：pty 上 `ls /` = 283 B / 2 行、管道上 = 74 B / 17 行）。也就是说
§5.1 字面上的"native 用管道、wasm 用 `--wasm-case` 的 tty"两边 fd 类型不同，
`ls /` 会比两个不同环境。这条按 §5.3.3 的同一逻辑处理——它是**前置条件，不是归一化**：
两侧都钉成终端，于是 `docker run … -t` 加容器内的
`stty -F /dev/tty -opost rows 24 cols 80`（容器的 pty 默认 ONLCR，会把每个 `\n` 变
`\r\n`，而 guest 的 console 不转换；尺寸钉成 guest 报的 80×24）。`stty` 失败时容器
以 98 退出，工具把它报成 ENVIRONMENT，而不是一个静默的字节差。将来适配器若长出
"stdout 是管道"选项（fd 0 的 `stdin` 管道已经存在），这层钉法可以整段删掉、回到
§5.1 的字面命令行。

**native 腿**。容器内 `sh -c '…exec "$@" 2>&1' sh /bin/busybox <argv…>` 让管道承载
程序自己的写顺序（同 `tools/parity/all-applets.mjs` 的 `runNative`），`--hostname
alpine` 钉住 `-n`，env 恰好 `DEFAULT_ENVP` 两条。镜像不是按 tag 信任而是按**事实**
校验（见下一段），不一致就 exit 2 响亮拒绝——"比的是两个文件系统"这种失败不允许
悄悄发生；有 `Entrypoint` 的镜像同样拒绝，因为 §5.1 的 `/bin/busybox` 会被它顶掉
——`c6os-wasm-tty:alpine3.22-20261203` 正是这种派生 bundle
（`Entrypoint=./bin/run-tui.sh`），所以本机选中的是 `alpine:3.22`
（`sha256:0d7a267c3bfe`，3.22.8，与 committed rootfs 同源）。今天四条的真字节：
`ls /` 283 B / 2 行、`cat /etc/os-release` 188 B / 6 行、`uname -a` 118 B、
`busybox --list` 2031 B / 304 行，退出码全 0。

**先决条件：同一 rootfs + 同一个 ELF（§5.3.3）**。两条腿走同一个
`checkRootfsIdentity()`，对拍 `web/x64-alpine/image/{manifest.json,image.bin}` 的三样
东西：`/` 顶层、`/etc/os-release` 的字节、`/bin/busybox` 的 sha256（第 4 条命令的
对象）。**唯一放行的是容器运行时注入的条目**，逐条带实测理由，且每次运行打印一遍、
JSON 里逐条记录（`ignored[]` 带两侧取值和理由）：

| 路径 | committed | 运行中的容器 | docker export | 为什么放行 |
|---|---|---|---|---|
| `.dockerenv` | 无 | 有 | 有 | docker 在容器根创建的标记文件，不属 minirootfs；`ls -1 /` 不带 `-a` 看不见它，而 firmware manifest 列全部条目——这正是"用真实镜像打出的 firmware 看起来不一样"的根因 |
| `/etc/hostname` | 10 B | 13 B（= `--hostname alpine`） | 0 B | 启动时被 docker 守护进程 bind-mount 覆盖 |
| `/etc/hosts` | 79 B | 148 B | 0 B | 同上的 bind-mount |
| `/etc/resolv.conf` | 无 | 218 B | 0 B | 同上的 bind-mount |

四条命令都不读这些路径（`ls /` 只看顶层、`cat` 读 `/etc/os-release`、`uname` 读
`uname(2)`、`busybox --list` 读 applet 表）。其余一律不放宽：换一个 busybox（sha256
不同）、换一份 `/etc/os-release`、顶层少一个目录，都判 **FAIL**（不是 SKIP）。

**负验收（真的不同就必须拒）**：`--firmware build/parity/guest.c6img.gz`（busybox
fixture 的 rootfs，`/1`）→ 顶层少 `lib/media/mnt/opt/run/sbin/srv`、`/etc/os-release` 根本
不存在、`/bin/busybox` 的 sha256 不是 `6dcd5f01…`，三条问题一次报全，exit 1；四个
case 判 FAIL 而不是"跳过"。`/2` 的负样本同样合法：`tools/x64-docker-guest.mjs` 产出的
firmware 只带它自己的小 rootfs（实测 6 entries），于是缺
`dev/etc/home/…/var` 15 个顶层目录、`/etc/os-release` 不在，判 FAIL——`/2` 被接受
不等于它的 rootfs 被接受，先决条件这一层没有放宽。同一套规则在 `--self-test` 里
离线钉住（6 条 identity 断言：同一 rootfs→OK、只有 4 条注入项不同→OK 且四条都记为
waived、顶层缺目录→拒、os-release 不同→拒、busybox 不同→拒、每条 ignored 都带理由）。

**firmware 怎么来**（两条命令，都可复现）：
```
node tools/x64-docker-image.mjs alpine:3.22 --no-pull --out /tmp/alpine322_x86_64.c6img.gz
# /1：525 entries, blob 8,297,189 B, 3,759,671 B gz
node tools/x64-docker-guest.mjs --backend direct --rootfs <extracted rootfs> --firmware /tmp/dg-fw.c6img.gz
# /2：同一份 rootfs 条目 + modules[] 行 + 它们背后的 .c6wasm
```
`/1` 那份带 `.dockerenv` 与三个 0 B 的 `/etc/*`（export 把被覆盖的路径写成 0 B），
`/bin/busybox` 808,712 B、sha256 `6dcd5f0190e8f4b0…`，与 native 侧、与 committed
镜像**全同**。头部把两边并排打出来（native image 的 id 与 `/bin/busybox` sha256 一行，
guest rootfs 的同一条 sha256 一行 + `same ELF`），所以"同一份构建"是看出来的，不是
假设的。`--firmware <path>` 单独给就够：不启动 guest，只跑这段对拍。

**wasm 腿**。`--guest` 是**输入**：工具不调 x64lang、不调 wasm-ld、不碰网络，每个
case 用 adapter 自己的 `createRuntime` + `ImageFs` 起一次（argv/envp 由
`directProcessImage` 重写，§4.6，所以四条共用一个产物）。rootfs 默认用
`web/x64-alpine/image/`（它就是 alpine:3.22 那份 rootfs），`--firmware` 可换成打包
容器（`/1` 或 `/2`，见下段）。
**不走 `all-applets.mjs --wasm-case`**：那条通道无条件把 `/work` 和 `/fixture` 加进
firmware manifest，`ls /` 会变成比两个文件系统（§5.3.3 明令禁止）。guest 抛错时
`classifyBlocker()` 把它压成一行（`bad guest address A width W` → §3.3 的 TCB、
`guest trap at PC reason N`、x87 拒收、`-ENOSYS` 等），绝不打印调用栈。rootfs 先决
条件不满足与"guest 跑不动"是两种结论：前者 FAIL（§5.3.3），后者 BLOCKED（还没比）。

**`/2` 容器（两种版本都收）**。`--firmware` 现在按文件自身的 `format` 分派：
`parseFirmwareContainerAny()` 读头部，`c6os-x64-alpine-image/1` 走原来的
`parseFirmwareContainer()`（行为一字未变），`/2` 走 `parseFirmwareContainerV2()`。
`/2` 的 `entries`/`blob` 就是 guest rootfs（与 `/1` 同一套 entry 校验），而
`modules[]` 的每一行连同 `parseFirmwareContainerV2()` 返回的 `modules` Map（键是
`m.path`，值是 modules blob 里的那段窗口）一起交给 adapter 自己的
`createModuleStore({manifest, modules, modulesBlob})`，再以
`createRuntime({ moduleStore })` 起 guest。这正是页面 Worker 唯一的那条模块通道
（`worker.js` → `createModuleStore` → `__x64_host_load_module`），工具里没有第二条
loader；`directProcessImage` 依旧按窗口表重写 argv，所以四条命令仍共用一个产物。
`/1`（以及默认的 committed rootfs）没有 `modules` 行，store 是 `null`，
boot 与 `/2` 出现之前逐字节相同。头部会多打一行
`modules N row(s) -> adapter module store M entry(ies), … B of .c6wasm [paths]`，
JSON 里是 `wasm.firmware.modules = { rows, bytes, storeEntries, paths }`。
`/2` 的直接多模块产物（`tools/x64-docker-guest.mjs --backend direct` 的 `--out`）
今天能端到端跑通这条管道：解析 → store → adapter boot → 四条判定，四条都给
`BLOCKED` 和一行 `lift-side trap: bad guest address 0x0 width 0x8`（TCB，§3.3），
不是崩溃也不是字节差。缺行/缺字节是**带类型的错误**（`ModuleStoreError`
`ENOTFOUND`/`ENOBYTES`，自测里离线钉住）。

**blocker 行不再钉地址**。以前那行写死成 `0x110541e7 [d9 f3] fpatan`，而 x87 的墙
之后又挪了三格（`fpatan` → `frndint` → 按施工上下文今天是 `0x1105428a [d9 fd]` =
`fscale`；闸门自己不 lift，这个位置它只从 lifter 给的行里读），钉死的三元组早就
过期。现在 `classifyBlocker()` 只从 trap 文本里取：lifter 的行是
`0x… [d9 fd] x87 unsupported by the direct backend`（§3.1 的格式），地址与字节都在
里面，**助记符由字节推出来**（x87 `d9 f0..ff` 组的小表，ISA 事实，与镜像里的点位
无关）；文本自己点了名就采用文本的。没有地址窗口的行明说"没有窗口"，绝不编一个。
"这个产物还跑不了、下一片负责"的人话保留；`--self-test` 用三条真实格式的 trap 行
（fpatan/frndint/fscale）钉住"读文本而不是读常量"，并断言 fscale 那行里没有旧
fpatan 三元组的影子。只给 `--firmware`（没有产物）时只打印"哪一片拥有它"的一句，
不带任何地址。

**拿静态产物跑一遍会看到什么**。今天能拿到的"能启动"的产物只有静态 busybox 的直出
（`build/parity/guest.wasm`，或 `/tmp/b0.wasm`，sha256 `fb2f5fa3…`，都是 busybox
1.36.1-uclibc），而闸门要的是**镜像自己的**那份动态 busybox。用
`--guest /tmp/b0.wasm --firmware /tmp/alpine322_x86_64.c6img.gz` 跑：
- `ls /`（283 B）与 `cat /etc/os-release`（188 B）**逐字节相同**——先决条件、fd 钉法
  与比较内核都是对的；
- `uname -a` 与 `busybox --list` 判 FAIL，并各印一行"为什么"（诊断，不是归一化）：
  - `uname -a`：`os` 字段是 busybox `-o` 的**编译期常量**（uClibc 版印 `GNU/Linux`，
    alpine 的 musl 版印 `Linux`），不是 utsname 字段；`sysname`/`machine` 相同。
  - `busybox --list`：404 条 vs 304 条 applet。
  换句话说，**第 3、4 条要的是镜像自己的 ELF**，换成另一份 busybox 就必然不同；
  这正是先决条件里 `/bin/busybox` 的 sha256 那条在管的事。
- 真正的红是"没有那份产物"：整跑不带 `--guest`（只给 `--firmware` 也够）时，四个
  case 是 `BLOCKED`，一行是"这个产物还跑不了、下一片负责"+"哪一片拥有它"，
  **不是** rootfs 那一行——rootfs 对拍此时是 OK 的。

同一对命令把 `/1` 换成 `/2`（rootfs 同样是 alpine:3.22，只是多了 `modules[]`
两行）得到**同一张表**（283/188/61/2777 B、2 绿 2 红），头部多一行
`modules 2 row(s) -> adapter module store 2 entry(ies)`——即 `/2` 的 rootfs 是同一份
文件系统、store 也真的建起来了，四条判定的字节与 `/1` 完全一致。再换成
`--guest /tmp/dg-out`（`tools/x64-docker-guest.mjs --backend direct` 打出的动态多模块
直出，sha256 `6de92214…`），四条给 `BLOCKED` + `lift-side trap: bad guest address
0x0 width 0x8`：管道跑到底了，红在 TCB（§3.3/§4.1），不在闸门。

**JSON**（`--json <file>`）是确定性的：无时间戳、无绝对临时路径，两侧的合并字节以
`mergedB64` 一起记入（一份文档就是证据），`rootfs.{committed,native,guest}` 记录三样
被比的东西、`busyboxElf` 两边的 sha256 和 `ignored[]`（每条注入项的路径、两侧取值、
理由），`--dry-run --json` 连跑两次 sha256 相同。

**边界**。只用 docker 的是 native 腿：docker 缺失是 exit 2 的 `ENVIRONMENT` 行，
不是 guest 的 FAIL；`--self-test`、`--dry-run`、wasm 腿都不需要 docker，也不需要
wasm 工具链、网络或特定的宿主 PATH。这个闸门需要 docker，因此**不**注册进
`tools/ci/**` 的确定性套件。

**每条命令等哪一片**（§5.2 的表的复述，便于对照红/绿）：四条全部等 S5a–S5d 落地；
`ls /`、`busybox --list` 还要求 S5d 的 390 个指针表入口全对；`cat /etc/os-release`、
`uname -a` 可能还要 S5e 的 `td->locale`。今天这四条的 wasm 侧一行 blocker **是读出来的、
不是写死的**：拿一个能启动的动态直出（`/tmp/dg-out`）跑，四条都在
`bad guest address 0x0 width 0x8`（§3.3/§4.1 的 TCB）上 `BLOCKED`；拿真正的镜像自己
那份动态 busybox 去 lift，按施工上下文 lifter 还停在 libc 的 `0x1105428a [d9 fd]`
（`fscale`，§0）——那一条本工具不测（它不 lift），只负责把 lifter 的行照读。
两种红都落在 x87/TCB 那些切片上，不是闸门的比较逻辑。

### 5.6 A/B 引导差异（诊断）

**要解释的矛盾**：同一对真实镜像（`alpine:3.22` 自己的 `/bin/busybox` +
`libc.musl-x86_64.so.1`，未中和、未重编）、同一个 lifter 产物族，两种引导给出不同结果：

- **A**：`x64lang … --backend=direct --soft-mmu --argv busybox,cat,/etc/os-release` 直出，
  `tests/direct_host.mjs` 起 → `guest trap at 0x0000000011041453 reason 4`、exit 132、0 字节
  （`cat`、`ls`、`uname`、`df`、`echo` 全一样）。
- **B**：同一镜像对打出的 `/tmp/dg3-out` 走 `web/x64-alpine` 的 adapter，
  `s5-four-commands.mjs --guest … --firmware …` 报 `cat /etc/os-release` PASS（188 B 逐字节）、
  `busybox --list` PASS（2031 B），而 `ls /`、`uname -a` 是 0 字节 / exit 0。

**三句话结论**：

1. **A 与 B 的差别不是 argv、不是宿主、不是初始栈，是产物的发射计划。** A 的手写 lift 命令
   **漏了 `--lift-all`**：`--stats` 一边 `direct_functions=3860`、一边 `4192`，差值 332 正好是
   `plan=4192` 减 `reachable=3860`；busybox 的 `main`（guest `0x10007505`）只在 B 的
   `__w_slot` 表里。`0x11041453` 是 `__cstart` 里那条 `call *%r12`，`%r12` 就是 `main`。
2. **B 的 `cat`/`--list` 是真执行**，不是"重写 argv 绕开了没发射的函数"：把 A 的同一个产物
   放进 B 的宿主、用三种 argv 各起一次，三次都是同一个 trap（§5.6.6）。
3. **B 的 `ls /`、`uname -a` 的 0 字节不是 trap、不是 applet 没跑，是 `writev(2)` 在直出链路
   上没有任何一层实现**：`WM_SYS_PTR` 没有 20、adapter 的 `DIRECT_PRETRANSLATED` 没有 20、
   `dispatchInner` 没有 `case 20`，c6os 内核落到 `-ENOSYS`
   （`abi/wasm-linux/wasm_syscall.c6:1653`），而 musl 的 `__stdio_write` 把 `cnt<0` 当写失败、
   置 `F_ERR` 并**把缓冲区扔掉**、返回 0，于是 applet 正常 exit 0、字节一个也没落地。

#### 5.6.1 差异表（每个数都是实测）

| | **A**：lift-time `--argv` + `direct_host.mjs` | **B**：adapter + 运行时重写 argv |
|---|---|---|
| lift 命令行 | `--backend=direct --soft-mmu --argv …`（**无** `--lift-all`） | `tools/x64-docker-guest.mjs` 的默认命令行（`:508`，**带** `--lift-all`） |
| `--stats` 关键三项 | `reachable=3860 plan=4192 direct_functions=3860` | `reachable=3860 plan=4192 direct_functions=4192` |
| funcref 表（elem 段） | **3860** 项 | **4192** 项 |
| func 段函数数 | 3891（elem + 31：发射器自己的 helper/包装，两侧同为 31） | 4223（elem + 31） |
| `__w_slot` 选择链里的地址 | 3863 项（3860 + 3 条字节模式误命中），`0x10007505` **不在** | 4195 项，`0x10007505` **在** |
| 产物 | 30,469,782 B | 33,021,616 B（`/tmp/dg3-out`）/ 33,021,637 B（同 argv 重打） |
| `cat` / `--list` / `uname` / `ls` | 四条全在 `0x11041453` reason 4，132，0 字节 | `cat` 188 B、`--list` 2031 B 真字节；`ls`/`uname` 0 字节 exit 0 |

`--lift-all` 在同一份 argv 上多花 2,551,855 B（+8.4%）：`data_bytes 630170 → 563184`、
`data_segments 928 → 794`、`dropped_code_bytes 827321 → 894307`（体多了，被丢弃的不可达
代码反而少了）；`reachable` 与 `plan` 一字不变，变的只有 `direct_functions`。

**argv 只动过程镜像那几十个字节**，这点可以量化钉住：同一条 A 命令只把 `--argv` 从
`busybox,cat,/etc/os-release` 换成 `busybox,--list`，产物 **30,469,782 → 30,469,761 B**，
差 **21 B** = 字符串少 13 B（`cat\0/etc/os-release` 28 B → `--list` 15 B）+ 指针块少一个
argv 字 8 B；`--stats` 的 `plan`/`reachable`/`direct_functions`/`dispatcher` 全不变。
B 侧同样：`dg3-out`（烘 `--list`）与 `b_cat_liftall`（烘 `cat`）也正好差 21 B。

#### 5.6.2 Q1：`directProcessImage` 改的是什么、初始栈在哪

`_applyDirectProcessImage`（`web/x64-alpine/web/adapter.mjs:6547`）在 `_createGuestProcess`
的末尾、`_start` 之前调用（`:6767`），它只做两件事（栈行增长是第三件，本次没触发）：

```js
/* adapter.mjs:6579 */
const image = directProcessImage({
    argv: proc.argv || [], envp: proc.envp || [],
    scratchBase: scratch.base, auxv,
});
const stringsAt = scratch.host + DIRECT_ARGV_BASE;      /* 0x200 */
/* 必要时把栈行按 directStackRowGrowth 拉长（240 B < 0x100 偏置，不触发）*/
bytes.set(image.text, stringsAt);                        /* ① 字符串 + 16 B AT_RANDOM 种子 */
for (let i = 0; i < image.words.length; i += 1)
    view.setBigUint64(rsp + i * 8, image.words[i], true); /* ② [argc][argv…][envp…][auxv…] */
```

`directProcessImage`（`:310`）本身只有两处"重指"，其余 auxv 原样搬（`for (const pair of auxv)`
循环，只有 `AT_RANDOM=25` 换成 `scratchBase+0x200+textLen`、`AT_EXECFN=31` 换成新 `argv[0]` 的
指针）；`W_*` 常量是发射器的（`DIRECT_ARGV_BASE=0x200`=`W_ARGV_BASE`、
`DIRECT_STACK_BIAS=0x100`=`W_STACK_TOP_BIAS`、`DIRECT_XMM_BASE=0x800`=`W_XMM_BASE`、
`DIRECT_AT_RANDOM=0x9e3779b97f4a7c15`=`W_AT_RANDOM_SEED`，
`/tmp/ch24/src/x64/wasm/module.c6:2217`）。

**两条通道里初始栈的实况（直接读实例的内存与窗口表，不靠假设）**：

| | A（烘进去的） | B（adapter 重写后，argv=`/bin/busybox,cat,/etc/os-release`） |
|---|---|---|
| 窗口表 | 8 行：`scratch 0x100+0xf00`、`busybox 0x10000000+0xc7000`、`libc 0x11000000+0xa6000`、`stack 0x7fffff010000+0x801000` | 同左（同一份发射器布局） |
| guest `rsp` | **0x7fffff810f00**（栈行顶 − 0x100） | **同一个值**（rsp 是烘在代码里的常量，adapter 不移动它） |
| `argc` | 3 | 3 |
| `argv[0..2]` | `0x300/"busybox"`、`0x30d/"cat"`、`0x311/"/etc/os-release"` | `0x300/"/bin/busybox"`、`0x30d/"cat"`、`0x311/"/etc/os-release"` |
| `envp` | **`["FOO=bar"]`**（发射器唯一的默认，`module.c6:2216`；没有 `--env`） | `["PATH=/bin:/sbin:/usr/bin:/usr/sbin","ENV=/etc/profile.d/c6os-curl.sh"]` |
| auxv | `3=0x40 4=0x38 5=0xc 6=0x1000 7=0x11000000 9=0x6ed1 17=0x64 23=0x0 25=0x324 31=0x300` + `AT_NULL` | 同左，**只有** `25=0x364`、`31=0x300`（值不变、指向的字符串变了） |
| 字符串区 `scratch+0x200` | `"busybox\0cat\0/etc/os-release\0FOO=bar\0"` + 种子 `15 7c 4a 7f b9 79 37 9e` ×2 | `"/bin/busybox\0cat\0/etc/os-release\0PATH=…\0ENV=…\0"` + 同一个种子 |
| 块大小 | 29 字 = 232 B | 30 字 = 240 B（adapter 日志 `block=240B`） |

所以 Q1 的答案是：**adapter 只重写过程镜像那一块**——字符串区（`0x200` 起、到 `0x800` 的 XMM
spill 块为硬边界，`:324` 抛错）、`[argc][argv…][NULL][envp…][NULL][auxv…]` 指针块（写在**烘进
代码的那个 rsp**上，不搬栈）、以及必要时把栈行按 `directStackRowGrowth`（`:427`）拉长。
它**不发布 TCB**、不改 `%fs` base、不改 `AT_BASE`/`AT_ENTRY`/`AT_PHDR`：TCB（`%fs:0` 自指针、
TLS 行、FS base）是 S5a 在**模块自己的代码**里写的，两条通道跑的是同一段 wasm，字节相同。
它唯一"补"的另一件事是 envp——lift-time 那条通道**根本没法表达**环境（`--argv` 之外没有
`--env`，烘死 `FOO=bar`），所以 envp 重写是必要的，argv 重写只是方便。

**A 的 trap 与 argv 无关，可以当场证伪**：把 A 的产物（`a_cat.wasm`）交给 **B 的宿主**，
`createRuntime({argv})` 分别给 `["/bin/busybox","busybox","--list"]`、
`["/bin/busybox","echo","hello"]`、`["/bin/busybox","cat","/etc/os-release"]`，三次结果：

```
A-artifact ["busybox","--list"]      rc=132 bytes=0 traps=["x64lang: guest trap at 0x11041453 reason 4"] syscalls={}
A-artifact ["echo","hello"]          rc=132 bytes=0 traps=["x64lang: guest trap at 0x11041453 reason 4"] syscalls={}
A-artifact ["cat","/etc/os-release"] rc=132 bytes=0 traps=["x64lang: guest trap at 0x11041453 reason 4"] syscalls={}
```

`syscalls={}` 说明 trap 早于第一条系统调用——即它发生在 `main` **之前**，所以在 A 的产物上
"`--argv busybox,--list` 能跑通"这个观察不可能来自 argv（那条观察用的是 `--lift-all` 打出来的
产物，见 §5.6.6）。

#### 5.6.3 Q3：`0x11041453` 是 `call *%r12`，目标是 busybox 的 `main`

`libc+0x4142b`（无名符号，紧跟在 `_init` 之后；`0x4145d` 才是导出符号 `__libc_start_main`）：

```
4142b: 41 55         push %r13 ; movslq %esi,%rax ; push %r12
41432: 4c 8d 6c c2 08  lea 0x8(%rdx,%rax,8),%r13    ; r13 = &envp
41437: 49 89 fc      mov %rdi,%r12                  ; r12 = main（第 1 个实参）
41446: e8 61 98 02 00  call 6acac
4144b: 89 df / 4c 89 ea / 48 89 ee                 ; edi=argc, rdx=envp, rsi=argv
41453: 41 ff d4      call *%r12                    ; ← A 的 trap 行指的 where（调用点）
41456: 89 c7         mov %eax,%edi
41458: e8 39 2c fd ff  call 14096 <exit>
```

`%r12` 来自 busybox 的 `_start`：`6efe: 48 8d 3d 00 06 00 00  lea 0x600(%rip),%rdi  # 7505`
（下一条 `6f05: jmp 6020 <__libc_start_main@plt>`），`0x7505` 是 busybox `main` 的函数首字节
（`push %rbx; lea 0x9be5e(%rip),%rdi; …; cmpb $0x2d,(%rdi)`——剥离 argv[0] 前导 `-` 那一段）。
本产物的模块基址是 `0x10000000`（窗口表 kind 1 的两行就是 busybox 与 libc），所以 **guest 地址
= `0x10007505`**。

`0x11041453` 在 trap 行里指的是**调用点**（不是目标）：`wl_call_table`（`lower.c6:4328`）在
miss 时用的是 `wl_set_rip(ins->addr)` 留下的 rip，而 `wl_dispatch_miss`（`lower.c6:4443`）用的是
**目标地址**（`WL_RIP = WL_TMP2`）。这条区别很重要：A 的行给的是调用点，§5.6.5 的 `sh` 那行给
的是目标。

**目标有没有体，直接查产物的 `__w_slot` 选择链**（`wl_emit_slot_helper`，`lower.c6:1296`；每一项
的字节形状是 `20 01 20 00 42 <sleb addr> 51 1b 21 01`，所以地址可以从 code 段里精确取出来）：

```
a_cat.wasm    : __w_slot 3863 项（3860 + 3 条误命中）；_start 0x10006ed1 在；__cstart 0x1104142b 在；
                busybox main 0x10007505 不在
b_cat_liftall : __w_slot 4195 项；同上三项：在、在、在
/tmp/dg3-out  : __w_slot 4195 项；同上三项：在、在、在
```

elem 段与 func 段给同一结论：A `elem=3860 / func=3891`，B `elem=4192 / func=4223`。
`plan=4192` 里那 332 个被 `skip`/`cand` 规则挡住的体，就是 `--lift-all` 打开的那一批；`main`
属于它，因为 `main` 只被**值命名**（`_start` 的 `lea 0x600(%rip),%rdi` 把函数地址当**实参**交给
`__libc_start_main`，没有任何直接分支指向它），而 §4.2b 的 `wm_mark_reachable` 只跟"同一函数
内、被 `call *r`/`jmp *r` 真正转移的那一个寄存器"，跨函数传出去的函数指针不跟
（`module.c6:2860` 起的注释）。所以这是**§4.2b 记过的基线决定的直接后果**，不是新 bug：只有
`--lift-all` 会把这批可选的体一起发射。

#### 5.6.4 Q2：B 的 0 字节是 `writev(2)` 无人实现（输出真的进了下水道）

闸门原样重跑（本机 docker 可用，native 腿 4/4 绿）：

```
s5-four-commands: wasm leg — dg3-out (33021616 B) through the adapter, one boot per case, no rebuild
  1  ls /                 FAIL     0 B  exit 0   first difference at byte 0; lengths 283 B (native) vs 0 B (wasm)
  2  cat /etc/os-release  PASS   188 B  exit 0   merged write-order bytes + exit code identical
  3  uname -a             FAIL     0 B  exit 0   lengths 118 B (native) vs 0 B (wasm)
  4  busybox --list       PASS  2031 B  exit 0   merged write-order bytes + exit code identical
s5-four-commands: 4 cases — native 4/4 PASS; wasm 2/4 PASS, 2 FAIL, 0 BLOCKED
```

同一份产物、同一个 adapter，按 case 打出 `rt.stats().syscalls`，规律一次就现形：

| 命令 | 相关 syscall | 字节 | 判定 |
|---|---|---|---|
| `cat /etc/os-release` | `open, fstat, read×2, **write×1**, close` | 188 | 真字节 |
| `busybox --list` | `dup2, **write×608**` | 2031 | 真字节（busybox 把 fd 1 dup 到 2，两 fd 同是 console） |
| `echo hello` | `**write×1**` | 6（`hello\n`，native 同 6 B） | 真字节 |
| `uname -a` | `uname, **writev×1**` | **0** | 失败 |
| `df -h` | `open, fstat, read×2, **writev×1**, close` | **0** | 失败 |
| `ls /` | `clock_gettime, stat, open, fstat, getdents64×2, newfstatat×17, close, **writev×2**` | **0** | 失败 |

`writev` 就是那条分界线：**走 `write(2)` 的 applet 出字节，走 musl stdio 的 applet 一个字节都
不出**。原因是四层都缺 20：

- 发射器：`WM_SYS_PTR`（`module.c6:1020`）没有 20，所以 `writev` 的缓冲区参数**不被翻译**，
  `a1`（iovec 数组）原样是 guest 地址；
- adapter：`DIRECT_PRETRANSLATED`（`adapter.mjs:225`）没有 20，所以 `ptrOf` 也不翻；
  `dispatchInner` 的 switch（`:6119` 起）没有 `case 20`，于是落到 `kernelCall`；
- c6os 内核：`wasm_syscall_impl` 没有 writev 分支，落到
  `return (i64)(-WASM_ENOSYS)`（`abi/wasm-linux/wasm_syscall.c6:1653`），返回 **−38**；
- musl：`__stdio_write`（`build/wasm-linux/musl-src/src/stdio/__stdio_write.c`）在 `cnt < 0` 时
  `f->wpos = f->wbase = f->wend = 0; f->flags |= F_ERR; return 0;`——**缓冲区直接扔掉，错误不外
  传**，`printf`/`fputs` 的返回值被 applet 忽略，applet 继续跑完并 `exit 0`。

所以那 0 字节既不是"applet 悄悄死了"（syscall 直方图里 `getdents64×2`、`newfstatat×17`、`uname`
都在，applet 真的跑到了业务代码），也不是"另一条代码路径"（同样的派发、同样的
`applet_main[]`），而是**字节在 applet 之下、stdio 与内核之间被吞掉**。`c6WriteCalls=0 /
c6WriteBytes=0` 也印证：内核的写通道一次都没被走到。"输出去了 nowhere"，不是"没有输出"。

#### 5.6.5 `sh -c 'echo hi'`：第二处墙，`longjmp` 的续点没有被命名

B 的宿主上 `sh -c 'echo hi'` 打出 `hi\n`（3 B，native 也是 3 B / rc 0），随后
`guest trap at 0x10047ed9 reason 4`，rc=132。逐层钉住：

```
busybox 0x47ed3: ff 15 8f d5 07 00   call *0x7d58f(%rip)   # GOT 槽 0xc5468 <setjmp>
busybox 0x47ed9: 89 c3               mov %eax,%ebx         # setjmp 的返回点（= trap 的 where）
GOT[0xc5468] 运行时值（读活实例内存）= 0x1105dc13 = libc+0x5dc13 = setjmp/_setjmp（已在 __w_slot 表里）
libc 0x5dc13 __setjmp: … 48 8b 14 24 mov (%rsp),%rdx ; 48 89 57 38 mov %rdx,0x38(%rdi)
libc 0x5dc10 _longjmp 尾：ff 67 38   jmp *0x38(%rdi)        # 跳回 0x47ed9
```

也就是说：`setjmp` **在**表里、调用**成功**；是 `longjmp` 那条 `jmp *0x38(%rdi)` 把控制权送回
ash 的 `evaltree` 中部，而 `0x47ed9` 既不是函数入口、也不在 `__w_resume` 的续点表里，于是
`wl_dispatch_miss` 用**目标**当 `where` 报 reason 4。为什么没被命名：`lf_setjmp_call`
（`/tmp/ch24/src/x64/lift/scan.c6:274`）只认 `ins->mnem == M_CALL && ins->dst.kind == K_REL`——
**直接 `call rel32`**；ash 这里是 `call *0x7d58f(%rip)`（内存间接），于是"接下来那条指令是
续点"这条规则没触发，`lf_mark_leaders` 不给它 leader、`lf_note_setjmp_cont` 也不记它。
这与 IR 参考实现记录的现象同形（`tools/x64lang/README.md:625`：`sh -c 'echo hi'` 打出 `hi`
之后 reason-4 trap，rc=132）——**两边卡在同一处语义，不是直出后端独有的坑**。

同一镜像里还有一条同类的未发射项，值得记一笔：`sigsetjmp`（`libc+0x5e587`）在 A/B 两个产物的
`__w_slot` 表里**都不在**（`setjmp`/`longjmp` 在），ash 若走到信号相关路径会以同样方式 reason 4。

#### 5.6.6 Q4：B 的 PASS 是用户 `docker run` 那条路上的真执行

**是，但要看清"是"的是什么。**

- `cat` 的 188 B 不可能在不执行派发的情况下产生：它要 `openat("/etc/os-release")` + `read` +
  `write`，输出与容器里 `/bin/busybox cat` 逐字节相同；`--list` 要 608 次 `write` 打出 304 行
  applet 表。整条链是 `__cstart` 的 `call *%r12` → busybox `main` →
  `run_applet_no_and_exit` → `applet_main[applet_no]`，与原生同一个入口、同一张表。
- adapter 里**没有任何按 applet 的特例**：`_applyDirectProcessImage` 无分支地只写过程镜像；
  同一产物、同一宿主、只换 argv 就分别得到 `cat` 188 B / `--list` 2031 B / `echo` 6 B /
  `uname` 0 B——差别全部来自 guest 自己的 argv 与它走的代码路径。
- **但 B 之所以过，是产物带了 `--lift-all`**：`main` 不在 A 的 `__w_slot` 表里（§5.6.3），所以
  A 在第一条间接转移上就死；B 的表里有它，`call *%r12` 落到真体上。这不是"adapter 的重写恰好
  避开了没发射的函数"——重写只动过程镜像那 240 B；反而 A 的产物在 B 的宿主上用三种 argv 全是
  同一个 trap。
- `--lift-all` 正是**产品路径**的默认：`tools/x64-docker-guest.mjs:508`
  `args.push('--backend=direct', '--soft-mmu', '--lift-all')`，README 的"从 Docker 镜像构建
  guest"一节与 `x64-docker-guest.args.test.mjs:105` 都把 `--lift-all` 钉在命令行里；
  `/tmp/dg3-out.stamp.json` 也记着它出自这个工具。换句话说：**A 那条手写命令不是用户路径**，
  它是 §4.2b 特意没有跟的"值命名"形状在默认计划下的必然结果。

结论：B 的 PASS 可以当验收证据，**前提是验收钉住产物的构造方式**（`direct_functions == plan`，
或直接要求 `--lift-all` 的 stamp），否则同一套判定会在一份"看起来一样"的产物上给出一半的绿。

#### 5.6.7 Q5：四条命令（`echo hello`、`--list`、`sh -c 'echo hi'`、`df -h`）的剩余缺口与通道

这四条出自 `tools/x64lang/README.md:623-626`（IR/native 参考实现的验收行），今天在直出 +
adapter 通道上逐条是：

| 命令 | 今天 | 剩余缺口 | 归谁 |
|---|---|---|---|
| `echo hello` | **绿**：6 B `hello\n`（native 6 B），`write×1` | 无 | — |
| `busybox --list` | **绿**：2031 B / 304 行（native 同），`dup2 + write×608` | 无 | — |
| `sh -c 'echo hi'` | 3 B `hi\n` 之后 reason 4 @ `0x10047ed9`，rc 132 | `longjmp` 续点没被命名（§5.6.5）：setjmp 的身份识别只认直接 `call rel32` | lifter 发现期（`scan.c6::lf_setjmp_call`） |
| `df -h` | 0 B，rc 0（`writev×1`） | ① `writev(2)` 无人实现（§5.6.4）；② 修完 writev 才会露出 `df` 本身的问题——IR 参考实现记的是 libc `mbsrtowcs` 里的空指针访问（rc 134，`README.md:626`），直出侧**未测**；③ `df` 打印的是 statfs 的容量/占用，wasm 侧 `/` 是 ImageFs、容器侧是 overlay，**数值不同源**，字节比对前必须先按 §5.3 定"排除数值列/只比形状" | adapter（writev）、lifter（`mbsrtowcs` 那次 null）、§5.3 的定义（**已落 §5.3.2**：`tools/x64lang/s5-df-columns.mjs`；writev 落地后同一次 boot 的 stdout 是 67 B 表头 + 0 行，见 `web/x64-alpine/tests/check-writev-node.mjs`） |

**能不能用今天的验收通道表达这四条？** 分两层：

- **运行时层（adapter）能**：`createRuntime({argv:[…]})` 就是任意 argv——`s5-four-commands.mjs`
  给的是 `argv: ['/bin/busybox', ...caseDef.argv]`（`:1437`），`all-applets.mjs --wasm-case`
  给的是 `argv: ['/bin/busybox', ...spec.argv]`（`tools/parity/all-applets.mjs:320`）。运行时与
  adapter 都不需要改。
- **闸门层不能**：`tools/x64lang/s5-four-commands.mjs` 的 `CASES`（`:175`）是**写死的四条**，
  `parseArgs`（`:244`）没有能加 case 的开关，`--self-test` 又钉住 `CASES.length === 4` 与四条
  argv 的精确向量（`:673-676`）。所以 `echo hello` / `sh -c 'echo hi'` / `df -h` **今天没法通过
  这个闸门跑**，要加一次工具改动：
  - **文件**：`tools/x64lang/s5-four-commands.mjs`。
  - **改法**：`parseArgs` 里加可重复的 `--argv 'echo,hello'`（或 `--case`），收集成
    `opts.extra = [{ id, command, argv, compare: 'bytes' }]`；把现在遍历 `CASES` 的地方
    （`:1609`、`:1636`、`:1679`、`:1792`、`:1816`、`:1865-1887`、`:1948`）换成一个
    `const list = opts.extra.length ? [...CASES, ...opts.extra] : CASES`。
    `native` 腿的 `runNative(caseDef.argv)`、`runWasmCase(caseDef, …)`、`judge()`、
    `printWasmTable`、`tallyVerdicts` 已经全部按 `caseDef` 参数化，不用改；`compare` 传
    `'bytes'`（只有 `uname -a` 需要 `'uname-fields'`）。
  - **不要**做的事：别把新 case 塞进导出的 `CASES`——那会同时改 `--self-test` 的 4 条断言、
    §5.2 的表和 `tools/x64lang-parity.test.mjs` 的对拍口径。

#### 5.6.8 建议（哪条是验收通道，必须改什么）

1. **验收通道 = `--lift-all` 产物 + adapter 判定**（即 B 的形状），并把它变成**断言**而不是
   默契：闸门要么拒绝没有 `--lift-all` 痕迹的产物（读同目录的 `*.stamp.json`），要么自带一次
   `--stats` 对拍断言 `direct_functions == plan`。`--argv`/`--env` 的运行时重写是通道的一部分
   （envp 在 lift-time 根本无法表达），但它不是"能跑/不能跑"的变量，别再把 A 的结果当"同一门
   手艺的另一条引导"。
2. **文档与脚本里删掉 A 那条命令行**（或就地标注"不是产品路径：漏 `--lift-all`，`main` 无体，
   必定 `0x11041453`）。`tools/x64lang/README.md` 与 `x64-docker-guest.args.test.mjs` 已经是
   `--lift-all` 口径，只有本会话的手写命令不是。
3. **writev 在 adapter 一层修**（最小、不动 ABI、不动 lifter、不动内核）：`dispatchInner` 加
   `case 20`——用 `ptrOf(a1)` 得到 iovec 数组的线性偏移，按内核上限（1024）读 `cnt` 个 16 B 项，
   每一项的 `iov_base` **是 guest 地址**（三层都没翻过），过 `_directOffset` 后逐段
   `sysWrite(a[0], base, len)`，返回总字节或 `-EFAULT`；`recordSyscall` 与
   `c6WriteCalls/c6WriteBytes` 照现在的 `sysWrite` 路径自然记账。另一条路（`WM_SYS_PTR` 补
   `{20,2,3}` + 内核补 writev）跨两个仓库、还要同步 `DIRECT_PRETRANSLATED`，慢且更容易漂，
   不推荐。
4. **`sh -c` 的续点在 lifter 修**：`lf_setjmp_call` 增加 `M_CALL_IND` 分支——操作数是
   RIP-relative 的 8 B 槽时，用 plan 已经解出的 `GLOB_DAT`/`JUMP_SLOT` 行
   （`x64/link/relocs.c6:216`、`main.c6:1446` 记的"JUMP_SLOT/GLOB_DAT 行已在计划里"）查它的
   定义；定义是 setjmp 形状的函数体（`lf_setjmp_shape`）就照现有路径把返回点标成 leader 并
   `lf_note_setjmp_cont`。这条修完，`sh -c 'echo hi'` 才可能只差"ash 自己的 `write` 路径"
   （它已经在工作）。
5. **`df -h` 先定定义再谈字节**：数值来自 statfs，wasm 侧 `/` 是 ImageFs、容器侧是 overlay，
   按 §5.3 的同一逻辑这是**前置条件**（排除数值列、只比表头与行/列形状），不是归一化；
   `mbsrtowcs` 那次 null 访问是修完 writev 之后的下一个未知，直出侧未测，写进 §6 而不是在这里
   下结论。→ **定义与闸门已落 §5.3.2**：`tools/x64lang/s5-df-columns.mjs`（结论行
   `PASS via §5.3.2`），今天的形状是 67 B 表头 + 0 行 vs native 6023 B / 65 行。

## 6. 未测量（每条给原因）

| 事项 | 为什么没测 |
|---|---|
| ~~栈行尾部那处 `bad guest address` 的根因~~ **已定位 → §6.1** | 原记录：fault rip 恒为 `0x11065c8e`（libc+0x65c8e，`push 0x20(%rsp)`）；被压的值随 argv 变：默认 argv `0x1e8dde8`、`--argv busybox,echo,hello` `0x1e8dd18`，两者都在栈行（host `0x168d000` + 0x801000）末尾之下 0x218/0x2e8 字节。**结论见 §6.1**：不是窗口没铺、不是 spill/reload、也不是初始 rsp——是 `wl_push` 先减 rsp、再读内存源，`wl_load` 把**源操作数的 host 偏移**留在 `WL_TMP`，`wl_store` 又把它当 guest 地址翻译一次（`lower.c6:2308`）；disp 改一个字节即 −8（§6.1.2），最小复现的两种形状都给反例（§6.1.3），补丁与验收命令见 §6.1.6 |
| `--stats` 的 `relocs=1541`（S5c 直出侧） | 种子补丁只在本会话的 wrapper-store 探针里等效验证了**运行期效果**，没有把 `seed.c6` 真的编进直出树跑 `lf_count_rows`；1541 是按"IR 侧实测 + 两侧共用 `lf_count_rows`"推的 |
| Docker 侧四条命令的字节 | 本会话无网络、也不跑 docker；§5 只定义通道与判定，不冒充实测 |
| S5d 之后 `echo hello` 的 stdout | 墙在 §6 第 1 行那处，写系统调用一次都没到 |
| `td->locale` 是否挡住四条命令 | 没跑到 applet 正文；IR 侧的 F1（`df -h`→`mbsrtowcs`）是间接证据，不是这四条的实测 |
| `busybox+0xc4850` 表的目标条目 | `wl_call_table` 的探针在 `wl_flags_materialise` 之后读 `TMP2`，值被覆盖（读到 0x71bd 是污染值）；要精确得在 `wl_slot_of_target` 之后立刻落盘，本轮没做 |
| 390 个 synth seed 里有多少是"数据误判成函数" | 只看了总量与新墙位置，没有逐条对 `--survey` 的函数边界做人工审计 |
| `uname`/`openat`/`getdents64` 在 `--wasm-case` 通道里的现状 | 没有固件与 alpine rootfs 的本地副本可跑，属于 §5 的施工前提 |

### 6.1 栈行墙根因（诊断）

> 本节把 §6 表第 1 行从"只是形状吻合"改成实测结论。本会话是**只诊断**：没有改任何代码（并发 worker 正在改 `lower.c6`/`module.c6`），补丁以可盲贴的 diff 给出（§6.1.6）。
> 树：`/tmp/ch19` = lifter `51efc9f` + 已落的十八片，`/tmp/c6v/superc/c6c/build/c6c-v2` 构建；探针对 = `/tmp/dynroot/bin/busybox` + `/tmp/s5probe/libc.musl-x86_64.so.1`（sha `d30843e0…`）。

**一句话**：不是窗口行没铺、不是 spill/reload 丢值、也不是初始 rsp 没种。`wl_push`（`src/x64/wasm/lower.c6:2308`）先把 rsp 减 8、并把**目的地址**停在 `WL_TMP`，**然后才读源操作数**；读内存源必经 `wl_read_rm`→`wl_load`（`lower.c6:1099`），而 `wl_load` 的契约是"把翻译后的 **host 偏移**留在 `WL_TMP`"；`wl_store`（`lower.c6:1112`）接着把 `WL_TMP` 当 **guest 地址**再翻译一次。于是这次 push 的目的地址变成了**源操作数的 host 偏移**：它在任何窗口行里都不等于某个 base，`__w_xlate` 选中的候选行（最大 base ≤ addr，就是栈行）减法下溢，接受规则不成立，落到 `wl_emit_xfail`→`env.__x64_bad_addr`——报出来的正是那个 host 偏移。

同一处还有第二个错：x86 的 `push m` 在 rsp 移动**之前**读操作数（`wl_call_table` 的注释 `lower.c6:4264-4265` 把这一条写得很清楚："Intel reads the target operand *before* the return address is pushed"），而 `wl_push` 先 `local_tee WK_RSP` 再读，所以读到的基址是 `rsp-8`，比正确地址低 8 字节。两个错都在 `wl_push` 一个函数里，一个改动同时修掉。

#### 6.1.1 数据流（逐步，带可复现数值）

1. **guest 指令**：`libc+0x65c8e`，字节 `ff 74 24 20` = `push 0x20(%rsp)`；所在函数体起于 `0x65c60`（`push %rbp; push %rbx; … mov %rdi,%rbx; … sub $0x8,%rsp`），`0x20(%rsp)` 是它第 7 个入栈实参（entry 时在 `[rsp+8]`，24 字节的帧之后正好是 `rsp+0x20`）。
2. **那个槽是谁写的**：是**调用者**在 `call` 之前压第 7 个实参（寄存器或立即数形式），走 `wl_push` 的 IMM/REG 分支。那条分支没有读覆写 `WL_TMP`，`wl_store` 的 wat 里只出现**一次**翻译——所以**写是对的**，槽是正常铺好的 guest 栈内存。这不是"读没铺而写铺了"，是"读的那一半把目的地址弄丢了"。
3. **`wl_push` 的发射**（`lower.c6:2308-2323`，未修）：
```c
static void!error wl_push(WModule *m, WLower *l, WInsn *ins, WOperand *op)
{
    u8 size = op->size == 2 ? 2 : 8;
    try wl_set_rip(m, ins->addr);
    try wl_get_gpr(m, WK_RSP);              /* 先动 rsp */
    try w_op_i64_const(m, (i64)size);
    try w_op(m, WOP_I64_SUB);
    try w_op_local_tee(m, wl_local(WK_RSP));
    try w_op_local_set(m, (u32)WL_TMP);     /* 目的地址 = rsp-size */
    if (op->kind == (int)WKO_IMM) {
        try w_op_i64_const(m, (i64)op->imm);
    } else {
        try wl_read_rm(m, l, ins, op, 0);   /* 读源：末尾 wl_load 覆写 WL_TMP */
    }
    return wl_store(m, l, size);            /* 再翻译 WL_TMP：此刻它是 host 偏移 */
}
```
4. **两份互相打架的契约**：
```c
/* lower.c6:1099 —— wl_load：地址在栈上，值压回；地址经 wl_guard/wl_xlate_tmp
 * 翻译后**留在 WL_TMP**（soft-mmu 下是 host 偏移）。 */
static void!error wl_load(WModule *m, WLower *l, u8 size, bool sign)
{
    try wl_guard(m, l, size);
    try w_op_local_get(m, (u32)WL_TMP);
    try w_op(m, WOP_I32_WRAP_I64);
    return w_op_load(m, wl_load_opcode(size, sign), wl_align(size), 0);
}
/* lower.c6:1112 —— wl_store："Every caller computes the address with
 * wl_addr_into_tmp first"：它要的是 guest 地址。 */
static void!error wl_store(WModule *m, WLower *l, u8 size)
{
    try w_op_local_set(m, (u32)WL_TMP2);
    try wl_xlate_tmp(m, l, size);
    try w_op_local_get(m, (u32)WL_TMP);
    try w_op(m, WOP_I32_WRAP_I64);
    try w_op_local_get(m, (u32)WL_TMP2);
    try w_op_store(m, wl_store_opcode(size), wl_align(size), 0);
    return 0;
}
```
5. **别的调用点都绕开了这个坑，只有 `wl_push` 没绕**：
   - `wl_pop` 的 `pop r/m`（`lower.c6:2342-2347`）在 `wl_load` 之后用 `wl_addr_into_tmp` **重算**目的地址；
   - `wl_xchg`（`lower.c6:2638-2640` 的注释）明说："The address is recomputed for the store instead of reusing the loaded one: under --soft-mmu the load has already replaced WL_TMP with a host offset"；
   - `wl_mem_store_tmp`（`lower.c6:1146-1160`）专门开了一条"不要再翻译"的 store；
   - `wl_push_ret`（`lower.c6:4176-4189`）压的是常量，`WL_TMP` 不被读覆写。
   
   `wl_push` 是唯一"把目的地址停在 `WL_TMP`、再让**自己的读**去覆写它"的调用点。
6. **未修产物的 wat**（`wasm-dis /tmp/pm_up_soft.wasm`，`push (%rsp)` 那一条；`$4`=WK_RSP、`$17`=WL_TMP、`$18`=WL_TMP2）——两次翻译看得见：
```wat
(local.set $17 (local.tee $4 (i64.sub (local.get $4) (i64.const 8))))   ;; 目的地址=rsp-8，rsp 已改
(local.set $17 (local.get $4))                                         ;; 源基址 = 已减 8 的 rsp
…
(local.set $17 (if (result i64) … (then (i64.add (local.get $26) (global.get $8)))
     (else (call $__w_xlate (local.get $17) (i64.const 8)))))          ;; 第 1 次翻译
(local.set $18 (i64.load (i32.wrap_i64 (local.get $17))))              ;; 值读出，$17 现在是 host 偏移
…
(local.set $17 (if (result i64) … (else (call $__w_xlate (local.get $17) (i64.const 8)))))  ;; 第 2 次翻译
(i64.store (i32.wrap_i64 (local.get $17)) (local.get $18))
```
7. **窗口表**（从 `/tmp/w.wasm` 的 `__w_win_table` 读回；`module.c6:168-179` 的 kind 0/1/2/3/4）：

| 行 | base | size | host | kind |
|---|---|---|---|---|
| 0 | `0x0000000100` | `0x00000f00` | `0x0` | 0 scratch |
| 1 | `0x0004000000` | `0x00400000` | `0x10000` | 4 brk |
| 2 | `0x0006000000` | `0x00010000` | `0x410000` | 2 rt |
| 3 | `0x0010000000` | `0x000c7000` | `0x420000` | 1 busybox image |
| 4 | `0x0011000000` | `0x000a6000` | `0x4e7000` | 1 libc image |
| 5 | `0x0020000000` | `0x00100000` | `0x58d000` | 2 TLS |
| 6 | `0x0080000000` | `0x01000000` | `0x68d000` | 3 mmap |
| 7 | `0x7fffff010000` | `0x00801000` | `0x168d000` | 2 stack |

栈行 host 区间是 `[0x168d000, 0x1e8e000)`，`0x1e8dd18` 正落在里面——它是个**线性内存偏移**（模块线性内存 32,047,104 B = `0x1e90000`，栈行末尾 `0x1e8e000` 之下还有两页），不是 guest 地址。作为 guest 地址查表时，`__w_xlate` 找到的候选行是栈行（最大 base ≤ addr），`off = addr - base` 无符号下溢，`width > 0 && width <= size && off <= size - width`（`lower.c6:1252-1266`）不成立 → `wl_emit_xfail`（`lower.c6:1280`）→ `bad_addr(0x1e8dd18, 8)`。
8. **数值闭环**：初值 rsp = `mem->stack_top` = 栈行 base + 0x801000 − 0x100 = **`0x7fffff810f00`**（`module.c6:603-604`；1:1 形状下是 `wm_stack_top()`，`module.c6:490`；wat 里就是 `(local.set $4 (i64.const 140737480036096))`）；报的地址是源操作数的 host 偏移 → 源 guest 地址 = `0x7fffff010000 + (0x1e8dd18 − 0x168d000)` = `0x7fffff810d18`；未修的读基址是 `rsp_old − 8`、位移 `0x20` → `rsp_old = 0x7fffff810d00`，距初值 `0x200` = 512 B。默认 argv 的 `0x1e8dde8`（§6 表第 1 行）是同一公式、深度 `0x130` = 304 B：两行的差 `0xd0` 全部来自深度。

#### 6.1.2 站点的判决性实验（把"推断"变成"测量"）

除了 24 个 x87 中和位（`87 c0`）之外**只改一个字节**：把 `libc+0x65c8f`（`push` 的 disp 字节）从 `0x20` 改成 `0x18`（`/tmp/s5probe/libc.65c8e-disp18.so`），仍用**未修**的树 lift：

```
# --argv busybox,echo,hello，disp=0x20：bad guest address 0x0000000001e8dd18 width 8   (134)
# --argv busybox,echo,hello，disp=0x18：bad guest address 0x0000000001e8dd10 width 8   (134)
# 默认 argv，          disp=0x20：bad guest address 0x0000000001e8dde8 width 8   (134)
# 默认 argv，          disp=0x18：bad guest address 0x0000000001e8dde0 width 8   (134)
```

两组都正好 **−8**。一条命令同时钉住三件事：(i) 站点确实是 `libc+0x65c8e` 这条 push；(ii) 报出的地址是**源操作数**的 host 偏移（不是 `rsp-8` 的目标地址）；(iii) 读用的基址是**减 8 之后**的 rsp。默认 argv 与 `--argv` 的差只是深度，不是常量。

#### 6.1.3 最小复现（单模块、静态、无 libc、无 `--lift-all`、无 x87）

`/tmp/pr_pm.c`（gcc `-nostdlib -static -no-pie -O0 -e _start`）：

```c
__attribute__((naked)) void _start(void)
{
    __asm__ volatile (
        "movl $0x88, %eax\n"   /* 136 */
        "pushq %rax\n"         /* 寄存器形式：发射正确，[rsp-8] = 136 */
        "pushq (%rsp)\n"       /* 必须在 rsp 移动前读 [rsp] = 136 */
        "popq %rdi\n"
        "movq $60, %rax\n"
        "syscall\n");
}
```

native 退出码 136。未修直出两种形状都错，修后两种都对：

| 形状 | 未修 | 修后 |
|---|---|---|
| 1:1（默认，无 `--soft-mmu`） | exit **0**（错值，静默） | exit 136 ✓ |
| `--soft-mmu` | `bad guest address 0x0000000001c23ef0 width 8`（134） | exit 136 ✓ |

- **1:1 为什么是 exit 0**：那条路径里 `wl_guard_tmp` 检查完把**同一地址**留在 `WL_TMP`（guest 地址 = 内存偏移），`wl_store` 于是把刚读到的值写回**源槽**（等于没写），`[rsp-8]` 保持旧内容，`pop` 读到垃圾 → 静默错。这条错**不依赖 `--soft-mmu`**。
- **soft 的 `0x1c23ef0`**：该模块栈行 host `0x1423000`、size `0x801000`；第一次 push 后 rsp 的 host 是 `0x1c23ef8`，读基址 `rsp-8` → `0x1c23ef0`，逐位吻合。
- 这个程序只有 6 条指令、一个模块，`--lift-all` 与 x87/TCB/argv 都不在场，所以 §3 的三层（x87、TCB、栈行尾）与它无关。

#### 6.1.4 类别判定与排除清单

**判定：(d) 其它**——具体是"发射器的 scratch 槽别名"：`WL_TMP` 在同一函数里既当"待写目的地址"又当"刚翻译过的读地址"，读覆写了写。它**不是** (a) 窗口没铺、(b) spill/reload 丢值、(c) 初始 sp 没种。

| 假设 | 反证命令 | 输出/结论 |
|---|---|---|
| (a) scratch 行（kind 0）没为本模块铺 | `node /tmp/winprobe.mjs` | 表第 0 行在：base `0x100` / size `0xf00` / host `0x0`；报错地址在栈行 host 段，不在 0x100 段 |
| (b) spill/reload 丢值 | `grep -n 'W_STATE_BASE = 0x100' src/x64/wasm/module.c6`（= `:96`）+ 上表 | 溢出块是 `0x100` 起的 scratch 行；`wl_spill`/`wl_reload` 只碰 `0x100..` 与 XMM 块；报错地址是栈行 host 偏移 |
| (c) 初始 rsp 没种 / 种成 host 值 | `grep -n 'local.set \$4' /tmp/f3.wat` | `(i64.const 140737480036096)` = `0x7fffff810f00` = guest 栈顶 −0x100，**是正确的 guest 值**；`wm_initial_stack`（`module.c6:2050` 注释）只把 argv/auxv 写到栈行的 host 偏移，不写 rsp |
| 栈行太小 / 少一行 | `node /tmp/winprobe.mjs`（打印 `mem bytes 32047104`）+ 6.1.1 第 7 条的表 | 栈行覆盖 guest `0x7fffff010000..0x7fffff811000`；源 `0x7fffff810d18` 在行内 |
| soft-mmu 快路径缓存脏 | `grep -c '__w_xlate' /tmp/f3.wat` | miss 路径确实调 `$__w_xlate`，候选行就在表里；缓存只影响命中，不影响接受规则 |
| x87 中和（`87 c0`）引入 | 6.1.3 复现 | 最小复现不含 x87 |
| `--lift-all` 引入 | 6.1.3 的 1:1 行 | 默认形状、无 `--lift-all` 也错（且是静默错） |
| `--argv` 只是常量变化 | 6.1.2 两组 disp | 地址 = 深度 + 位移；argv 只改深度（`0x130` vs `0x200`） |
| `--soft-mmu` 引入 | 6.1.3 两行 | 1:1 形状错在"不报错"；soft 只是把它变成可诊断的 trap |

#### 6.1.5 与 `--lift-all` 的关系（决定先修谁）

实测（未修的树，`--backend=direct --soft-mmu --argv busybox,echo,hello`）：

| 构建 | `--stats` | 产物 | 结果 |
|---|---|---|---|
| 默认可达性 | `reachable=3860 plan=4192 direct_functions=3860` | 30,368,518 B | **132**：`guest trap at 0x0000000011041453 reason 4`——`libc+0x41453` 的 `call *%r12`（musl 启动桩把 `main` 间接调过去），目标不在已发射的 3860 个函数里 |
| `--lift-all` | `reachable=3860 plan=4192 direct_functions=4192` | 32,920,211 B | **134**：本节这堵墙（`0x1e8dd18`） |

所以：

- **`--lift-all` 只是提前暴露它**。那条 lowering 不受 `lift_all` 影响（`wl_push` 里没有 `l->lift_all` 的任何分支），任何直出产物运行到 `push m*` 就错；6.1.3 已用"单个静态 ELF、默认形状"直接证明。
- **默认路径当前的门是那处 reason 4，不是这堵墙**。修了 push 之后默认构建照样 132、同一 trap 地址（实测 `wdef_fix` vs `wdef_up`：产物同为 30,368,518 B、sha 不同、退出码与 trap 地址逐字节相同）。
- 因此优先级：**push 修复不是 S5e 的前置，也不能拿 §5 的四条命令给它验收**；它是每条直出产物的语义 bug，应当单独、立刻落地（改一个函数、两侧都有反例、可测）。默认路径那 332 个未发射函数（4192−3860）仍归 S5b/S5d 的可达性，S5e 之前必须先解决它——两堵墙**并行**，不是同一堵。

#### 6.1.6 补丁提案（可盲贴）

文件 `src/x64/wasm/lower.c6`，函数 `wl_push`（`lower.c6:2307` 起）。只挪 5 行代码（外加注释）：rsp 的减/写放到读源操作数**之后**，值留在 wasm 操作数栈上（下面压的是地址计算的三个 i64），`WL_TMP` 只用于真正的目的地址。不新增 local、不改别处。

```diff
--- a/src/x64/wasm/lower.c6
+++ b/src/x64/wasm/lower.c6
@@ -2304,21 +2304,32 @@
     return 0;
 }
 
-/* push r/m/imm and pop r/m: the guest stack, not the wasm stack. */
+/* push r/m/imm and pop r/m: the guest stack, not the wasm stack.
+ *
+ * The operand is read *before* rsp moves, which is Intel's order: `push (%rsp)`
+ * pushes the word rsp points at and `push 0x20(%rsp)` the caller's slot at
+ * +0x20, not the slots below them. Reading it after the decrement also lost the
+ * destination address: wl_read_rm ends in wl_load, which leaves the *host*
+ * offset of the source in WL_TMP, and wl_store then translated that offset as a
+ * guest address -- a window miss that traps on an address the guest never named
+ * under --soft-mmu, and in the 1:1 shape a store back to the source, so the
+ * pushed word never reached [rsp-8]. Keeping the value on the wasm stack under
+ * the address computation (both are i64) leaves WL_TMP free for the real
+ * destination. */
 static void!error wl_push(WModule *m, WLower *l, WInsn *ins, WOperand *op)
 {
     u8 size = op->size == 2 ? 2 : 8;
     try wl_set_rip(m, ins->addr);
-    try wl_get_gpr(m, WK_RSP);
-    try w_op_i64_const(m, (i64)size);
-    try w_op(m, WOP_I64_SUB);
-    try w_op_local_tee(m, wl_local(WK_RSP));
-    try w_op_local_set(m, (u32)WL_TMP);
     if (op->kind == (int)WKO_IMM) {
         try w_op_i64_const(m, (i64)op->imm);
     } else {
         try wl_read_rm(m, l, ins, op, 0);
     }
+    try wl_get_gpr(m, WK_RSP);
+    try w_op_i64_const(m, (i64)size);
+    try w_op(m, WOP_I64_SUB);
+    try w_op_local_tee(m, wl_local(WK_RSP));
+    try w_op_local_set(m, (u32)WL_TMP);
     return wl_store(m, l, size);
 }
 
```

（上面 diff 最后一行是**只有一个空格的空上下文行**，很多编辑器会吃掉行尾空白；若被吃掉，`patch`/`git apply` 照样能从 `@@` 头与前面的上下文定位，也可以直接用 6.1.1 第 3 条列出的"未修函数体"手工替换。）

为什么不动 `wl_load`/`wl_store` 的契约：`wl_mov`、`wl_pop`、`wl_xchg`、`wl_mem_store_tmp`、`wl_str_store`、`wl_push_ret` 都依赖它；`wl_push` 是唯一违反契约的调用点（6.1.1 第 5 条）。窗口表、`wm_initial_stack`、spill/reload 一律不动。

**证明命令（本会话都跑过）**：

```sh
# 1) 最小复现（单模块、静态）
gcc -nostdlib -static -no-pie -O0 -e _start -o /tmp/pr_pm.elf /tmp/pr_pm.c
./build/x64lang /tmp/pr_pm.elf --backend=direct            -o /tmp/pm.wasm
node tests/direct_host.mjs /tmp/pm.wasm --expect-exit 136
./build/x64lang /tmp/pr_pm.elf --backend=direct --soft-mmu  -o /tmp/pm2.wasm
node tests/direct_host.mjs /tmp/pm2.wasm --expect-exit 136
#   未修：exit 0 / bad guest address 0x1c23ef0(134)；修后：136 / 136

# 2) probe pair（--lift-all）
./build/x64lang /tmp/dynroot/bin/busybox --lib /tmp/s5probe/libc.musl-x86_64.so.1 \
  --backend=direct --soft-mmu --lift-all --argv busybox,echo,hello -o /tmp/w.wasm
node tests/direct_host.mjs /tmp/w.wasm --expect-exit 0 --expect-out /tmp/want_hello.txt
#   未修：bad guest address 0x0000000001e8dd18 width 8（134）
#   修后：exit code 0；stdout 与 "hello\n" 逐字节相同（6 B）

# 3) 静态产物闸门 + guest 行为
./build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu --stats -o /tmp/bb.wasm
sha256sum /tmp/bb.wasm ; stat -c%s /tmp/bb.wasm
node tests/direct_host.mjs /tmp/bb.wasm --expect-exit 0 --save-out /tmp/bb.out
#   未修 42,202,113 B / fb2f5fa3…；修后 42,202,113 B / 7a6530ed…
#   5) S5g 之后（cmovcc 写宽度，§6.1.10）：42,203,967 B / 45e9b643…（+1,854 B）
#   5 行 --stats 逐字节相同；bb.out 2,777 B 两棵树 `cmp` 相同、exit 0

# 4) d6 式差分（34 个 fixture：native vs 直出 --soft-mmu，比较退出码与 stdout）
#    两棵树都是 33/34 通过；唯一不合格的是 tests/fixtures/insns.c，见 §6.1.7
```

**对三件事的影响**：

- (i) **静态产物** `42,202,113 B`：**大小不变**，sha `fb2f5fa3…` → `7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e`；5 行 `--stats` 逐字节不变（`funcs=3921 … bytes=42202113 … unsupported_insns=0`）；guest 侧 `--list` 输出 2,777 B 逐字节不变、exit 0。**钉着 `fb2f5fa3…` 的地方必须重新钉**（`docs/x64lang-lifter-memory.md` 的 §8/§12 等）：语义变的是"会执行 `push m*` 的程序"，静态产物里必然有这种站点，所以 sha 一定变——这是修 bug，不是回归。 **S5g 之后**（cmovcc 写宽度，§6.1.10）这条命令读 **42,203,967 B / `45e9b643…`**：这一次大小也动了（+1,854 B），5 行 `--stats` 仍是 5 行、只有 `bytes=` 跟着走，`--list` 仍 2,777 B 逐字节不变。
- (ii) **405 applet parity**：补丁只改"真正执行 `push m*`"的程序语义，不碰窗口表、syscall 模型、argv 布局；`--list` 通道实测 guest 输出不变。405 全量要按 §5.1 的通道重跑（本地没有 alpine rootfs 副本，原因同 §6）。另注：附录 **C9** 记的 43,040,452 B / `94dce234…` 是 S5a 之前那棵树的数；本节的 42,202,113 B / `fb2f5fa3…` 与 `docs/x64lang-lifter-memory.md` §8 的钉值一致，是 `/tmp/ch19`（十八片全落）实测。
- (iii) **probe pair 产物**：`32,920,211 B` 不变（重排，指令条数与字节数不变），sha `40ee2107231d594345ef0dc63d064ca00d3c847861cb38a140c9ce5b0b5d971f` → `b00965d64172c06ce03c53be25593eeb3db27335259f879814025f2576e7a059`；guest 从 134 变成 exit 0 + stdout `hello\n`。

#### 6.1.7 顺带发现（不在本补丁范围）

`wl_cmovcc`（`lower.c6:2289`）在条件**不成立**时整条跳过，但 x86 的 32 位 `cmov r32` 即使不成立也要清高 32 位（写宽度语义）。实测 `/tmp/pr_cmov.c`：native exit 0，未修树与修后树**都** 170（高半 `0xAA` 没清）——两棵树完全相同，属既有 bug、与本补丁无关，需另开一片。它也是 6.1.6 第 4 条里 `insns` 差分"修后还剩一处差异"的原因（`cmov32n` 一条记录，偏移 1643）。

#### 6.1.8 若要继续审计同类问题

根因已可测，不需要打桩才能定位。若要把"还有哪些 lowering 会把 host 偏移当 guest 地址"一次查干净，最小仪器化是：在 `wl_store`/`wl_mem_store_tmp` 的 `wl_xlate_tmp` **之前**加一个 `soft_mmu`-专用断言——`WL_TMP` 落在任一窗口的 `[host, host+size)` 内就 `bad_addr(WL_TMP, size)`（或直接 trap 一个专用 reason）。它不改任何合法路径（合法的 guest 地址不会落在 host 段），命中数就是剩余的 double-translate 站点数；配一条 `grep -n 'WL_TMP' lower.c6` 的静态清单（"set 之后又被读覆写、再被 store 用"）交叉验证，两条都为零才收工。

#### 6.1.9 落地实测

补丁 `tools/x64lang/patches/d3-s5f-push-mem.patch`：`-p1`，接在 `d3-s5d-relative-reach.patch` 之后，3 个文件 **+107/−6** —— `src/x64/wasm/lower.c6` 的 `wl_push` +17/−6（就是 §6.1.6 的 diff 原样：5 行 rsp 计算移到读源之后，读到的值留在 wasm 操作数栈上、压在地址计算那三个 i64 下面）、`tests/run.sh` +50（`pushmem` fixture 的构建 + 两条 D6 腿）、新增 `tests/fixtures/pushmem.c` +40。`wl_load`/`wl_store` 的契约、窗口表、`wm_initial_stack`、spill/reload、`blocks.c6`/`encode.c6`/`module.c6`、`src/x64/lift/*` 一个字节都没动。

树：`/tmp/s5f/fresh` = lifter `main` `51efc9f` 全新副本 + 十八片 + 本片（`patch -p1` 全干净，无 `.rej`/`.orig`），`C6C=/tmp/c6v/superc/c6c/build/c6c-v2 PATH=/usr/bin:/bin sh build.sh` → `build/x64lang` **24,122,880 B / sha256 `10ca9d2d…`**，与施工树 `/tmp/s5f/work` 的二进制**逐字节相同**，`diff -r src`、`tests/run.sh`、`tests/fixtures/pushmem.c` 也相同。对照树 `/tmp/s5f/base18` = 同样十八片、不打本片（24,122,880 B / `a2bcc71d…`）。

**① 最小复现**（`tests/fixtures/pushmem.c`：naked `_start`，`mov $0x88,%eax` / `push %rax` / `push (%rsp)` / `pop %rdi` / `mov $60,%rax` / `syscall`；native 两种形状的参照都是 **136**）

| 形状 | 未修 | 修后 |
|---|---|---|
| `--backend=direct`（1:1） | exit **0**（静默错值） | exit **136** ✓ |
| `--backend=direct --soft-mmu` | `bad guest address 0x0000000001c22ef0 width 8`、exit **134** | exit **136** ✓ |

`tests/run.sh` 里这两条腿是 `pushmem_1to1` 与 `pushmem_soft`（外加一条 native 136 的参照）：未修树上 **5 ok / 4 FAIL**（每个形状两条 FAIL：`direct_host` 的退出码比不过 + 那条腿自己报 `bad`），修后 **5 ok / 0 FAIL**。两个方向都实测过。

地址为什么与 §6.1.3 差 `0x1000`：§6.1.3 的 `/tmp/pr_pm.elf` 是 `-O0 -e _start`、9,040 B、三个 LOAD；仓库 fixture 走 `tests/run.sh` 的 `FIXTURE_FLAGS`（`-O1`，4,848 B、两个 LOAD + NOTE），少一页镜像 → 栈行 host 基址低 `0x1000`，于是是 `0x1c22ef0` 而不是 `0x1c23ef0`。§6.1.3 的数字对它自己那枚 ELF 仍然正确；`run.sh` 的断言只看退出码，不看地址。

顺手核对 `wasm-dis` 的读法（否则会误以为补丁加了 local）：修后 `push %rax` 在 wat 里读成 `(local.set $18 (block (result i64) (local.set $56 (local.get $0)) … (local.get $56)))`——那对 `$56`/`$57` 是 Binaryen 把"值压在语句下面"还原成表达式树时**它自己**补的临时局部，模块里没有多：直接解 code 段，两棵树这条函数都是 **56** 个 local，产物也都是 2,060 B（只有 sha 不同）。所以 §6.1.6 的"不新增 local"成立——值确实躺在 wasm 操作数栈上、压在地址计算那三个 i64 下面，`wl_store` 开头那个 `local.set WL_TMP2` 顺手取走它。

**② probe pair**（`--lift-all --argv busybox,echo,hello`，中和 libc `d30843e0…`）

| 项 | 未修 | 修后 |
|---|---|---|
| 运行 | exit **134**，`bad guest address 0x0000000001e8dd18 width 8` | exit **0**，stdout 6 B 与 `hello\n` **逐字节相同** |
| 产物 | 32,920,211 B / `40ee2107…` | 32,920,211 B / **`b00965d6…`**（大小不变，只是重排） |

**③ 静态产物**（`/tmp/bb/busybox --argv busybox,--list --soft-mmu`）

| 项 | 未修 | 修后 |
|---|---|---|
| 大小 | 42,202,113 B | **42,202,113 B**（不变） |
| sha256 | `fb2f5fa3…d1549b7` | **`7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e`** |
| S5g 之后（cmovcc 写宽度，§6.1.10） | 42,202,113 B / `7a6530ed…` | **42,203,967 B（+1,854 B）/ `45e9b643f42c32ec3dc87165d4ca6fca39e2085fe4216077de4638de71560f17`**，`--stats` 仍 5 行、只有 `bytes=` 动，`--list` 仍 2,777 B |
| 5 行 `--stats` | 见下 | **逐字节相同**（两棵树 stats 块的 sha256 都是 `37fadb5d…`，`diff` 为空） |
| guest `busybox --list` | 2,777 B / `97dfde92…` / exit 0 | **2,777 B / `97dfde92…` / exit 0**（两棵树 `cmp` 相同） |

5 行 `--stats`（两棵树逐字节一致）：

```
stats backend=direct funcs=3921 blocks=75178 instructions=273379 syscalls=216 bytes=42202113 structured=2751 dispatcher=1165 reachable=3916 plan=3932 direct_functions=3916 direct_insns=273379 unsupported_insns=0
stats coverage=83 opcodes
stats soft_mmu=1 windows=7 mem_pages=484 mem_bytes=31719424
stats data_bytes=294227 dropped_code_bytes=840248 data_segments=264
stats backend=direct modules=1 relocs=0 copies=0 plts=0
```

**④ 405 applet parity**：`X64LANG_BIN=<fresh>/build/x64lang node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`、exit 0、25.6 s。harness 自己用新编译器重出的 `build/parity/guest.wasm` 42,278,564 B（大小不变，sha `b5caf69d…` → `2a5c8d53…`）。

**⑤ 单元测试**（`c6c -I src -test`）：`wasm/module` **186/0**、`lift` **512/0**、`link` **52/0**、`decode` **129/0**、`elf` **20/0**、`wasm/blocks` **13/0**、`wasm/lower` **4/0**、`wasm/encode` **4/0**，与 `docs/x64lang-lifter-memory.md` §8③ 记的 186/13/4/4 逐项相同。`wasm/lower` **自己没有 test 块**（那 4 条来自它 import 的 `wasm/encode`），本片既没有加测试块、也没有改任何期望——这条回归的家是 `tests/run.sh` 的两条 D6 腿（①），不是单元测试。

**⑥ d6 差分（34 个 fixture：native vs 直出 `--soft-mmu`，比退出码与 stdout）**：未修 **33/34**、修后 **33/34**，唯一不合格的仍是 `tests/fixtures/insns.c` 的 `cmov32n`（§6.1.7）。但**死点挪了**：未修树 `insns` 在第 3 条记录 `pushmem:…` 上就被自己的 `push m` 打死（`bad guest address 0x156a8`、exit 134、stdout 只有 47 B 的前两条记录）；修后它打满 4,163 B / 135 条记录，只剩 `cmov32n` 一条不同（`cmov32n:0000000000000005` vs `cmov32n:aaaaaaaa00000005`，报文 `first difference at byte 1642`，即 1 基 1643）。另外 25 个 fixture 的产物字节变了、**大小一个字节没变**（`insns` 247,255 B、`poprm` 18,703 B、`xchg` 29,694 B 两棵树相同），符合"只重排、不增删指令"。

**⑦ 补丁本身**：见开头的树——`-p1` 干净、`diff -r src` 相同、`sh build.sh` 通过、二进制与施工树逐字节相同；用这枚全新二进制复跑 ①–⑤ 得到同一批数字（`7a6530ed…`、`b00965d6…`、405/405、上面那 8 个单元测试计数）。 S5g 的同一套复核见 §6.1.10：`45e9b643…`、34/34、405/405、十个单元测试计数。

**⑧ 一处与本补丁无关的既有偏差**：探针对的 `--stats` 里 `relocs` 两棵树都读 **1540**，§6 表第 2 行记的是 1541。本补丁不碰重定位，两棵树在这五行上逐字节相同，所以那行记录保持原样，只在此标注。

复现命令（`<fresh>` 指上面那棵树）：

```sh
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/fixtures/pushmem.c -o build/fixtures/pushmem
./build/fixtures/pushmem; echo $?                        # 136（native 参照）
./<fresh>/build/x64lang build/fixtures/pushmem --backend=direct -o /tmp/pm.wasm
node <fresh>/tests/direct_host.mjs /tmp/pm.wasm --expect-exit 136
./<fresh>/build/x64lang build/fixtures/pushmem --backend=direct --soft-mmu -o /tmp/pm2.wasm
node <fresh>/tests/direct_host.mjs /tmp/pm2.wasm --expect-exit 136
# probe pair
./<fresh>/build/x64lang /tmp/dynroot/bin/busybox --lib /tmp/s5probe/libc.musl-x86_64.so.1 \
    --backend=direct --soft-mmu --lift-all --argv busybox,echo,hello -o /tmp/w.wasm
node <fresh>/tests/direct_host.mjs /tmp/w.wasm --expect-exit 0 --expect-out /tmp/want_hello.txt
# 静态产物
./<fresh>/build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu --stats -o /tmp/bb.wasm
stat -c%s /tmp/bb.wasm; sha256sum /tmp/bb.wasm          # 42202113 / 7a6530ed…
                                                        # S5g: 42203967 / 45e9b643…（§6.1.10）
```


#### 6.1.10 cmovcc 写宽度实测（S5g，§6.1.7 那一片的落地）

**结论**：`CMOVcc` 不是条件存储。x86-64 的 32 位写一律零扩展，而 `cmov r32` 无论条件真假都写目标（条件假时写的是目标自己的低 32 位），所以条件假也要清 32..63；16 位 `cmov r16` 只并低 2 字节、16..63 原样保留；64 位写满 8 字节。`wl_cmovcc` 原来把整条写放在 `if` 里，条件假就一条指令都不发——§6.1.7 记的就是这个。

**未修行为（两棵树都测，`/tmp/pr_cmov.c` 与 `insns.c`）**

| 用例 | native | 未修直出 | 修后直出 |
|---|---|---|---|
| `/tmp/pr_cmov.c`（高半 `0xAA`，条件假） | exit **0** | exit **170** | exit **0** |
| `insns.c` 的 `cmov32n` 记录 | `0000000000000005` | `aaaaaaaa00000005` | `0000000000000005` |

`pr_cmov.c` 的 170 与 1:1/`--soft-mmu` 无关，两种形状一样错；`insns.c` 的报文原本是 `first difference at byte 1642`（1 基 1643）。

**修法（`src/x64/wasm/lower.c6` 的 `wl_cmovcc`，唯一一处生产文件改动）**

```c
    try wl_read_rm(m, l, ins, src, 0);
    try w_op_local_set(m, (u32)WL_TMP2);
    try wl_cond(m, l, ins->cc);
    try w_op_if(m, (u8)WT_I64);
    try w_op_local_get(m, (u32)WL_TMP2);
    try w_op_else(m);
    try wl_get_gpr(m, dst->reg);
    try w_op_end(m);
    return wl_put_gpr(m, dst->reg, dst->size);
```

一个 select：条件真取源，条件假取目标现值，**两条腿都过 `wl_put_gpr`**。宽度策略本来就在那儿（`lower.c6:716`）——8 位写满、4 位 `i32.wrap_i64` + `i64.extend_i32_u`（两条腿都清 32..63）、2/1 位掩码合并（16..63 保留）——所以不需要新 local、不需要新 helper、不改 `wl_put_gpr`。`WL_TMP2` 照旧跨 `wl_cond` 携带选中值（`wl_cond` 不借它）；`WL_TMP` 一次都不碰，内存源的翻译结果（`wl_read_rm`→`wl_load` 留在 `WL_TMP` 的 host offset）不会被当地址复用——§6.1.5 的 `wl_store` 契约，也是 S5f 刚修过的那个坑。

**新 fixture `tests/fixtures/cmovwidth.c`（六条探针，每条记录都是整个目标寄存器）**

native 参照 = 同一份 C 用 `gcc -nostdlib -static -no-pie -O0`（-O1 会把常量折掉、cmov 消失，所以 `tests/run.sh` 的构建行带 `-O0`）：

| 记录 | 语义 | native（硬件） | 未修直出 | 修后直出（1:1 与 `--soft-mmu`） |
|---|---|---|---|---|
| `cmov32n` | 32 位、条件假 | `0000000000000005` | `aaaaaaaa00000005` | **`0000000000000005`** |
| `cmov32t` | 32 位、条件真 | `0000000077777777` | `0000000077777777` | `0000000077777777` |
| `cmov16t` | 16 位、条件真 | `aaaaaaaa00007777` | `aaaaaaaa00007777` | `aaaaaaaa00007777` |
| `cmov16n` | 16 位、条件假 | `aaaaaaaa00000005` | `aaaaaaaa00000005` | `aaaaaaaa00000005` |
| `cmov64t` | 64 位、条件真 | `deadbeefcafebabe` | `deadbeefcafebabe` | `deadbeefcafebabe` |
| `cmov64n` | 64 位、条件假 | `aaaaaaaa00000005` | `aaaaaaaa00000005` | `aaaaaaaa00000005` |

native 退出码 187 = 六条记录之和的低字节。未修树只差 `cmov32n` 一条（两形状都一样），修后两形状的 stdout 与 native **逐字节相同**、exit 187。16 位两条在未修树上就是对的——它们是这条修复的**反例守卫**：谁要是把"总是写"写成"总是零扩展 32 位"，`cmov16n`/`cmov16t` 立刻变红。

**静态产物（这一片真的会挪，是语义变更）**

`./x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu --stats -o out.wasm`：

| 项 | S5f 之后（旧钉值） | S5g 之后（本片） |
|---|---|---|
| 大小 | 42,202,113 B | **42,203,967 B**（+1,854 B） |
| sha256 | `7a6530ed3f100532b8acdce086613cd99283e59f951383196c192980dee1920e` | **`45e9b643f42c32ec3dc87165d4ca6fca39e2085fe4216077de4638de71560f17`** |
| 5 行 `--stats` | 5 行 | **仍 5 行**，只有 `bytes=` 从 42202113 变 42203967；`funcs=3921 blocks=75178 instructions=273379 syscalls=216 structured=2751 dispatcher=1165 reachable=3916 plan=3932 direct_functions=3916 direct_insns=273379 unsupported_insns=0` 与 `coverage`/`soft_mmu`/`data`/`modules` 四行逐字节不变 |
| guest `busybox --list` | 2,777 B / exit 0 | **2,777 B 逐字节不变 / exit 0** |

**那个程序里到底是哪些站点**（用一枚只加了一行 `fprintf` 的临时构建枚举，构建树 `/tmp/cmovw/probe`，不进货）：

- **526 个不同的 guest 地址**是 `cmovcc`：**313 个 `cmov r32`**（`size=4`）、**213 个 `cmov r64`**（`size=8`），**没有 16 位形式**；分布在 **361 个被 lift 的函数**里。
- `wl_cmovcc` 被调用 **643 次**＞526：被 dispatcher 回落重出的函数会把同一批 cmov 再发一遍（`w_abort_body` 丢弃结构化那具 body）。
- 单站增量是常数 **+3 B**（`w_op_else` 1 B + `local.get dst` 2 B；单站程序实测 +3 B、六站 fixture +18 B），**618 × 3 B = 测到的 +1,854 B**；也就是说 643 次里 618 次进了产物。
- 反汇编看到 **529** 条静态 `cmov`，差的那 3 条是 `0x4cb4e4`、`0x4d2970`、`0x4d67eb`，落在 plan 丢弃的 840,248 B 代码里（`dropped_code_bytes=840248`），从来没被 lift。

**d6 差分（34 条腿：30 个树内 `d6_case` + `insns` + `poprm` + `pushmem` 的 1:1/`--soft-mmu`）**

未修 **33/34** → 修后 **34/34**，且挪动的正是 `tests/fixtures/insns.c`：它现在打满 **4,163 B / 135 条记录 / exit 55**（与 native 相同），`cmov32n` 记录是 `0000000000000005`。这一条**不需要改任何期望文件**——`insns` 是 native-vs-lift 差分，没有存档 golden。其余 29 条腿的 stdout/exit 与本片无关地保持不变。

**单元测试**（`c6c -I src -test`，与 §6.1.9 ⑤ 逐项相同）：`wasm/module` **186/0**、`wasm/lower` **4/0**、`wasm/blocks` **13/0**、`wasm/encode` **4/0**、`wasm/flags` **9/0**、`wasm/alu` **23/0**、`lift` **512/0**、`link` **52/0**、`decode` **129/0**、`elf` **20/0**。`wasm/lower` 仍然没有 test 块（那 4 条来自它 import 的 `wasm/encode`），这条回归的家是 `tests/run.sh` 的 `cmovwidth_1to1` / `cmovwidth_soft` 两条 D6 腿，不是单元测试。

**405 applet parity**：`X64LANG_BIN=<fresh>/build/x64lang node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8` → `applets 405, cases 405, byte-identical 405, mismatched 0, excluded 184`、exit 0、25.7 s；harness 用新编译器重出的 `build/parity/guest.wasm` 42,280,418 B（S5f 时 42,278,564 B，+1,854 B，与静态产物同一个常量）。

**补丁与树**：`tools/x64lang/patches/d3-s5g-cmov-width.patch`（`-p1`，接在 `d3-s5f-push-mem.patch` 之后）三个路径 **+292/−4**——`src/x64/wasm/lower.c6` 只 `wl_cmovcc` **+27/−4**、`tests/run.sh` **+65**（构建行 + 两条 D6 腿 + 注释）、新增 `tests/fixtures/cmovwidth.c` **+200**。`wl_get_gpr`/`wl_put_gpr`/`wl_read_rm`/`wl_load`/`wl_store`、`blocks.c6`/`encode.c6`/`module.c6`、`src/x64/lift/*`、工具与其它文档一个字节都没动。全新树：干净 `51efc9f` → 二十一片 → 本片，`patch -p1` 全部干净（本片无 offset）、`diff -r src` 与 `diff -r tests` 全部相同、`sh build.sh` 通过、二进制与施工树**逐字节相同**（`55aa981354403efaaae800040c0f33a42a537ad493b7884f7e7f351a14ac3997`），用这枚全新二进制复跑 ①–⑥ 得到同一批数字（`45e9b643…`、34/34、405/405、上面十个单元测试计数）。

复现命令（`<fresh>` 指上面那棵树）：

```sh
gcc -nostdlib -static -no-pie -O0 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/fixtures/cmovwidth.c -o build/fixtures/cmovwidth
./build/fixtures/cmovwidth; echo $?                       # 六条记录 / 187（native 参照）
./<fresh>/build/x64lang build/fixtures/cmovwidth --backend=direct -o /tmp/cw.wasm
node <fresh>/tests/direct_host.mjs /tmp/cw.wasm --expect-exit 187
./<fresh>/build/x64lang build/fixtures/cmovwidth --backend=direct --soft-mmu -o /tmp/cw2.wasm
node <fresh>/tests/direct_host.mjs /tmp/cw2.wasm --expect-exit 187
./<fresh>/build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu --stats -o /tmp/bb.wasm
stat -c%s /tmp/bb.wasm; sha256sum /tmp/bb.wasm    # 42203967 / 45e9b643…
```

## 7. 风险与不做的事

**风险（按影响排序）**

1. **S5d 的产物放大**：`plan 1916→4192`、`bytes 9.92 MB→34.34 MB`（基线 → S5d
   累计；S5b/S5c 自己只到 10.49 MB 级）。若 CI 有产物
   大小上限或 `tests/run.sh` 的字节断言，S5d 必须先改断言再落地（断言的是"内容
   正确"，不是"体积不变"）。
2. **S5a 让每张动态产物 +1 MiB 内存**（TLS 行）。换来的是 TCB 有确定地址；不想付
   这个代价就得把 TCB 塞进已有行（例如 mmap 行首），那会与 guest 的 `mmap` 分配
   冲突，本计划明确不选。
3. **可达性/发现期的"多提升"风险**：S5b 和 S5d 都会让计划变大，错提升一个数据
   地址就是多一个假函数。守卫是 `unsupported_insns=0` + 新墙必须比旧墙更远 +
   静态产物 sha 不变，三条缺一不可。
4. **S5d 的新墙之后还有未知层数**：本轮已经把墙推了四格，但没有证据说 S5d 之后
   只剩一层。S5 的排期必须给"追墙"留出与 S5a–S5d 同量级的时间。
5. **adapter 的 kind-2 启发式**：S5a 之后 `kind===2 && 最大行` 仍选到 stack，但
   这是"栈行必须比 TLS 行大"的隐含假设；写进 §4.6，S5e 的 AT_BASE 验收跑一次
   `parseDirectBakedImage` 就是为了让它一旦不成立立刻红。

**不做的事**

- **不做真 TCB 的 TLS block/DTV**：这两张 ELF 没有 `PT_TLS`，`td->dtv` 只被
  `dlsym`/`dlopen` 读——libc 里**只有 1 处** `%fs:0x8`（`0x42715`，`dlsym`，
  §1.3 的直方图）；S5 不建模动态 TLS，`dtv` 保持 0，遇到 `__tls_get_addr` 就是
  下一阶段的事。
- **不做线程**：`pthread_create`/`clone` 的 TCB 只按主线程写；`%fs:0x30`（tid）
  先写 0，guest 若自己调 `set_tid_address` 会覆盖它，S5 不抢。
- **不在 wrapper 里跑 DT_INIT/DT_INIT_ARRAY**：IR 的 `@x64_init_program` 是
  loader 模型的一部分；直出如果要"faithful"，正确做法是让 guest 的初始化器
  遍历（libc+0x6acac）走**空列表**（S5c 的种子），而不是两边都跑一遍。
- **不搬 IR 的 `dispatch.c6` `set_force_tcb` 两处 hunk**：直出分支不经过
  `lift_program`；在 `run_direct` 里显式设置，语义更窄。
- **不用 `--allow-*`/警告/可达性白名单**：沿用 D4 的政策，表外指令与未知控制流
  一律硬错误。
- **不用 `--lift-all` 当解法**：S5b 之后它和默认产物逐字节相同（§3.4），它不改
  语义，只多发射不可达函数。
- **本仓库（c6os）里不改任何代码**：S5a–S5e 的落地在 lifter 仓库
  （`/media/winger/_dde_data/x64lang`），以 patch 形式提交，和 D3/D5 的补丁同一
  套流程；`web/`、`tools/`、`abi/`、`linux/`、`src/` 都不动（§4.6 的 kind 启发式
  和 §5.1 的 `--wasm-case` 通道都是已有的）。

## 附：本会话用到的可复现命令

- **C0** 构建与目录：所有 lifter 命令都在 `/tmp/s5base`（`main` + S1–S4a + D5-s0）的
  构建里跑；本文引用的 `/tmp/dynroot/<path>` 与 `/tmp/symroot/<path>` 是同 sha 的
  两份镜像副本（`sha256sum` 见 C1），任选其一。
- **C1** 身份：`sha256sum /tmp/dynroot/bin/busybox /tmp/dynroot/lib/libc.musl-x86_64.so.1`
- **C2** 字面拒绝：`cd /tmp/s5base && ./build/x64lang /tmp/dynroot/bin/busybox --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 --soft-mmu -o /tmp/s5-dyn.wasm --stats ; echo exit=$?`
- **C3** 中和 + 普查：24 个 `d9 f0..ff` 站点换 `87 c0`（`/tmp/s5probe/libc...`，sha `d30843e0…`），然后 `./build/x64lang … --lib /tmp/s5probe/libc.musl-x86_64.so.1 --soft-mmu --survey`
- **C4** 发射 + 跑：`./build/x64lang /tmp/dynroot/bin/busybox --lib /tmp/s5probe/libc.musl-x86_64.so.1 --soft-mmu -o <out>.wasm --stats`，`node tests/direct_host.mjs <out>.wasm --expect-exit 0`
- **C5** `%fs` 直方图：`objdump -d --no-show-raw-insn <elf> | grep -o '%fs:0x[0-9a-f]*' | sort | uniq -c | sort -rn`
- **C6** `__init_tp`/`__init_ssp`/`__cstart`：`objdump -d --no-show-raw-insn /tmp/dynroot/lib/libc.musl-x86_64.so.1 --start-address=0x4132a --stop-address=0x41545`
- **C7** RELR 槽计数：`readelf -SW <elf> | grep .relr.dyn` 拿 offset/size，按 gABI 位图解码（busybox 1058、libc 82）
- **C8** 窗口行：`node tests/direct_host.mjs <out>.wasm --expect-exit 0` 的 `loadWindows()` 打印（8 行布局的 base/size/host/kind）
- **C9** 静态守卫：`./build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o /tmp/bb-list.wasm` → 产物 43,040,452 B、sha256 `94dce2347b03dac75e3c05f8152c2b4789dabc9b2d77fc4359a3f26f50e15f7f`（这个 sha 是**产物**的，不是输入的；输入 `/tmp/bb/busybox` 是 1,145,088 B 的 ET_EXEC）
- **C10** `_start` 与 applet 派发：`objdump -d --start-address=0x6ed1 --stop-address=0x6f0a /tmp/dynroot/bin/busybox`；`objdump -d --start-address=0x71a8 --stop-address=0x71cc /tmp/dynroot/bin/busybox`
