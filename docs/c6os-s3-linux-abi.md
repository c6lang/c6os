# ESP32-S3 上的 c6os-linux-abi（MMU-less personality 端口）设计

状态：**M1 已在真板上通过**（`c6os s3 linux-abi: PASS`，见 §7.1）。
下一阶段 M2 = 用户态客机（Xtensa `syscall` 陷阱帧 + `PS.UM` + IROM 窗口）。

> **范围（用户 2026-12-08 决定，选项 C）**：第一步只做 **ABI 入口** —— 在 S3 上
> 导出 `linux.syscall` 风格的 c6os-linux-abi 表面（号表、参数顺序、`i64` 返回、
> x86_64 UAPI 结构布局、Xtensa 陷入绑定）并有单测；**不承诺**跑完整 Linux
> 用户态。客机执行器（原生重编译执行器，或 x64lang + 软件 MMU）后续再接。
> 本文 §6 的客机装载与 §7 的硬件客机验收因此属于**下一阶段**；本阶段以
> “ABI 入口可用 + 构建/单测绿 + 真板入口自测 PASS”为准。

## 1. 口径：什么算“支持 c6os-linux-abi”

`docs/c6os-linux-abi.md` §1/§2 已经定死了边界，本节只复述与 S3 有关的三条：

1. **同号、同参数顺序、同返回、同结构布局**：使用 x86_64 Linux 的
   `syscall_64.tbl` 号表、第 1..6 参数顺序、`i64` 返回（`>=0` 成功、`-errno`
   失败）、x86_64 UAPI 的字段宽度/偏移（8 字节指针与 `long`）。
2. **Linux 原生 ELF 二进制不兼容，必须重编译到目标架构**（§2 最后两行）。
   所以 S3 上的“支持”**不是**跑 x86_64 二进制，而是：同一份只使用本子集的
   源码，用 c6 重编译到 Xtensa，走**同一套号/参数/结构/语义**。
3. **libc ABI 不定义**、动态链接不加载。

因此 S3 端要交付的是：**内核侧的 linux ABI personality 在 Xtensa 上落地**，
外加一个按本 ABI 重编译的 Xtensa 客机程序作为端到端证据。

## 2. 能力模型：MMU 不是 ABI 的必要条件

`include/c6os/caps.h` 现在把 `C6OS_CAP_LINUX_ABI = MMU|USER|IRQ_USER`，
这把“**隔离**”和“**syscall 边界**”绑在了一起。S3 的真实能力是
`USER|IRQ_USER`（Xtensa 有 `PS.UM` 用户态、`syscall` 指令陷入、用户态可被
中断打断），缺的只有 MMU（没有地址空间切换，单地址空间）。

改动（`include/c6os/caps.h`）：

```c
#define C6OS_CAP_LINUX_ABI_FULL (MMU | USER | IRQ_USER)  /* 隔离式，语义不变 */
#define C6OS_CAP_LINUX_ABI_FLAT (USER | IRQ_USER)        /* 单地址空间（uClinux 式） */
#define C6OS_CAP_LINUX_ABI      C6OS_CAP_LINUX_ABI_FULL  /* 兼容旧用法 */
```

- x86-64 继续声明 `0x7`（FULL），行为零变化。
- S3 在 `LINUX_ABI=1` 时声明 `0x6`（FLAT）。
- Makefile 的解析期硬拒（`Makefile:46-48`）改成：`s3` 允许
  `LINUX_ABI=1`，但要求 `CAPS_S3` 至少含 `USER|IRQ_USER`，且构建必须带
  `-DC6OS_LINUX_ABI_FLAT=1`；`tools/chk-caps.sh` 增加 FLAT 规则。
- **写实**：FLAT 模式没有进程间内存隔离（用户态能读写内核内存），
  只用于单进程/受信客机；`docs/c6os-linux-abi.md` 增加一节说明。

## 3. 端口面（personality 需要的 hook）

`include/c6os/port.h` 的“用户态/地址空间契约”就是 personality 的端口接口。
FLAT 端口的实现策略（M1 已按此落地，见 `port/s3/linux_abi.c`）：

| hook | FLAT（S3）实现 |
|---|---|
| `port_as_create/destroy/ref/unref/activate/current` | 单 AS：句柄恒为 `1`，引用计数空操作 |
| `port_as_map(as, vaddr, paddr, bytes, prot)` | 用户窗是**固定 VA 区**（见 §4）；`paddr!=0` 时从物理帧/镜像拷入；`paddr==0` 时清零 |
| `port_as_map_zero` | 同上一律清零 |
| `port_as_unmap/protect` | 记账 + 返回 0（无 PTE 可改） |
| `port_as_user_range_ok(as, va, len, prot)` | 只做 `va..va+len` 是否落在用户窗内的范围检查 |
| `port_as_translate` | 恒等映射（`*out_pa = va`） |
| `port_as_copy`（fork COW） | v1 返回 `-ENOSYS`（fork 在 FLAT 上先不做）；线性复制可作为后续 |
| `port_pf_resolve` | 恒返回 0（无缺页） |
| `port_phys_*` / `port_kmalloc` | 复用 S3 现有的堆/内存原语；用户窗直接从 `.extheap`/PSRAM 划一段 |
| `port_user_enter(as, entry, rsp, arg)` | 置 `PS.UM=1`、`a1=rsp`、`a2=arg`，`callx` 到 `entry` |
| `port_user_set/get_fsbase` | 空实现（Xtensa 无 FS 基址；TLS 不在 v1） |
| `port_fpu_*` | 空实现（S3 构建无 FPU 上下文保存需求） |
| `port_linux_arch_init` | 装 `syscall` 向量、用户窗清零、`lx_proc_init` 之后由 main 调用 |

> M1 的偏差（写实）：`port_user_enter` 只做“换栈 + 调函数”，**不置 `PS.UM`**；
> 用户窗是 `.bss` 里 4KB 的一页，而不是 256 KiB 的预留区；
> `port_as_user_range_ok` 在 FLAT 下等于“落在 DRAM 且不是 0/IROM/外设”（无隔离）。
> 这三条都是 M2 要收紧/替换的，见 §7.1。

## 4. 地址空间与用户窗（FLAT）

- 用户窗：物理内存里**连续**的一块（v1 建议从 `.extheap` 顶端划 256 KiB，
  或 PSRAM 一段），VA 采用**恒等映射**（VA==PA），这样 `port_as_translate`
  与内核的 `u64` 用户指针直接可用，不需要 MMU。
- 布局：`[0x00000, 0x3FFFF]` 客机代码+数据（blob 由内核拷入），
  `[0x40000, 0x7FFFF]` 栈（向下增长），`brk` 从 blob 末尾开始。
- 越界一律 `-EFAULT`；内核指针（例如 S3 的 flash/PSRAM 区）不在窗内，
  因此 `lx_user_ok` 会拒绝。

## 5. 系统调用陷阱绑定（关键设计点）

x86_64 用 `rax=nr, rdi,rsi,rdx,r10,r8,r9` 传 7 个 64-bit 字。Xtensa 是 32 位、
寄存器组窄，且 c6 的 `u64` 在寄存器里是**成对**的。**号/参数顺序/返回语义
不变**，只把“怎么把 7 个 64-bit 字交给内核”定义成端口绑定：

```c
/* 客机侧（abi/xtensa-linux/lx_abi.h） */
typedef struct {
    u64 nr;          /* 低 32 位 = x86_64 syscall nr，高位必须 0 */
    u64 a1, a2, a3, a4, a5, a6;
    u64 ret;         /* 返回：i64，成功 >=0，失败 -errno */
} LxCall7;

static inline i64 lx_syscall7(u64 nr, u64 a1, ...);   /* 填结构 + syscall 指令 */
```

- 客机：`a2 = &LxCall7`，执行 `syscall`。
- 内核：`port/s3/linux_asm.S` 的 `s3_syscall_entry` 保存 `a0..a15`
  （`s3_syscall_frame`），C 侧 `s3_syscall_dispatch` 从 `a2` 读结构 →
  填 `LxRegs{rax=nr, rdi=a1, ..., r9=a6}` → `lx_syscall(&r)` →
  把 `r.rax` 写回结构的 `ret` 字段 → `retw` 回到客机下一条指令。
- 这与 `docs/c6os-linux-abi.md` §3.1 的
  `linux.syscall(nr:i64, a1..a6:i64) -> i64` **同构**：wasm32 端用宿主桥，
  Xtensa 端用内存结构 + `syscall` 指令，两者都是“7 个 64-bit 字”的搬运方式。
- 好处：不需要为 64-bit 值设计 Xtensa 寄存器对约定，C 侧 `u64` 语义直接正确。

> M1 的绑定：内核上下文直接调 `s3_linux_syscall(nr, a1..a6)`
> （`port/s3/linux_abi.c`），它填同一个 `LxRegs` 并调 `lx_syscall()`。
> 即“§5 的 C 侧一半”已经可用并被真板验证；缺的是 Xtensa `syscall` 指令
> 陷阱帧那一半（M2）。

## 6. 客机装载（v1：flat blob，不做 ELF32）

- `linux/elf64.c` 只吃 ELF64（x86_64），Xtensa 工具链出 ELF32；v1 不扩
  加载器，改用**固定链接地址的 flat blob**：
  `tests/s3/hello_user.c6` 用 `c6` 编译、`xtensa-...-ld` 链接到
  `0x00000000`（用户窗起点）→ `objcopy -O binary` →
  `tools/embed-blob.py` 生成 `.c6` 源里的 `const u8` 数组（或直接链接进
  `.flash.rodata` 并由内核拷到用户窗）。
- 内核侧 `tests/t_s3_linuxabi.c6`：
  1. `port_linux_arch_init()`（装 `syscall` 向量、清用户窗）；
  2. 把 blob 拷到用户窗 `0x0`，按 c6os-xtensa 客机约定搭栈
     （`argc/argv/envp/auxv` 用 32 位槽，属 loader 约定，不是 syscall ABI）；
  3. `port_user_enter(1, entry, rsp, 0)`；
  4. 客机 `write(1, "hello from s3 user\n", 19)` → 串口；`exit_group(0)` 结束；
  5. 内核打印判据 `c6os s3 linux-abi: PASS`。
- ELF32/xtensa 加载器、`fork`、`mmap`、动态链接 = 后续里程碑，不在 v1。

## 7. 验收

1. `make LINUX_ABI=1 S3_LEAN=1 S3_MAIN=tests/t_s3_linuxabi.c6 s3` 构建通过，
   `tools/chkimg.py` OK，`esptool image-info` 无 `load addr 0x0` 的 PADDING 段。
2. 烧板：串口出现 `c6os s3 boot`、`c6os s3 linux-abi bringup`、
   `hello from s3 kernel ABI`、`write ret=25`、`unknown ret=-38`，随后
   `c6os s3 linux-abi: PASS`，且无 `*** TRAP`。**M1 已达成**（§7.1）。
   下一阶段（M2）追加：`hello from s3 user`（真用户态客机）。
3. `c6os-arch-esp32s3` 描述符：`linuxAbi:{supported:true,
   entry:'s3_linux_syscall', guest:null, mode:'flat'}`，`reason` 说明
   “FLAT = USER|IRQ_USER、单地址空间无 MMU 隔离、客机需重编译到 Xtensa、
   入口已在真板验证、用户态客机属 M2”；`capabilities.process:true` 不变。
4. `node tools/c6os-arch/cli.mjs run --all --require-linux-abi` 四端全绿。
5. 回归：`make x86-sched`/`check-linuxabi`/`check-alpine` 不变（x86 仍走 FULL）。

### 7.1 M1 实测现状（2026-12-09，真板通过）

已交付并验收：

- `include/c6os/caps.h` 的 `C6OS_CAP_LINUX_ABI_FLAT` + `config.h` 的
  `C6OS_LINUX_ABI_FLAT`；`LINUX_ABI=1` 时 `CAPS_S3=6`，Makefile 门禁放行并加
  `-DC6OS_LINUX_ABI_FLAT=1`（`tools/chk-caps.sh` 矩阵：`s3 6 1` OK、
  `s3 0 1` FAIL、`x86 7 1` OK）。
- `port/s3/linux_abi.c`：FLAT 端口面（单 AS、VA==PA 用户窗、
  `port_as_copy`→`-ENOSYS`、`port_phys_*`/`port_kmalloc` 接到 S3 系统堆）、
  32 KB personality 内核堆（一个进程槽 4352 B + 8 KB 栈 + fd/vma 表，在第一次
  分配前接管系统堆），以及 ABI 入口 `s3_linux_syscall(nr,a1..a6)`：填
  `LxRegs{rax,rdi,rsi,rdx,r10,r8,r9}` → `lx_syscall()` → 返回 `rax`
  （i64，成功 `>=0`、失败 `-errno`）。
- `tests/t_s3_linuxabi.c6`：内核上下文里调 `write(1,…)` 与未知号，断言 `>0`
  与 `-ENOSYS(-38)`，然后打印 `c6os s3 linux-abi: PASS`。
- 真板串口（干净构建 + 烧写，hash 已验证）：

  ```
  c6os s3 boot
  c6os s3 linux-abi bringup
  hello from s3 kernel ABI
  write ret=25
  [lx] ENOSYS nr=9999
  unknown ret=-38
  c6os s3 linux-abi: PASS
  ```

### 7.2 M1 踩到的四个坑（都已修，`Makefile` / `port/s3/linux_abi.c`）

1. **IROM 只有第 1 页被 ROM 映射**：M1 镜像的 `.flash.text` 有 164 KB，跨 3 个
   64 KB IROM 页，而没有二级 bootloader（`S3_APP_BASE=0`）时 ROM 只映射第 1 页
   ⇒ 第 2/3 页取指得到 0 ⇒ `cause=0`（现场 `pc=port_as_current+0x2`，指令本身
   合法）。默认镜像 `.flash.text` 只有 64 KB 内，所以从没暴露。
   修：FLAT 门禁里加 `-DS3_FLASH_AUTO_MAP -DS3_FLASH_FORCE_MAP`
   （`FORCE_MAP` 是因为 ROM 把第 1 页标成有效，走“已有效就早退”永远映射不到
   2/3 页）。
2. **call0 代码调进 windowed 函数**：工具链 libgcc 只有 windowed multilib，
   `__udivdi3/__ashldi3/__lshrdi3/…` 以及闭源库那份 `mem*/str*` 都是
   `entry`/`retw`；内核与 LX 代码是 `-mabi=call0`，交叉调用 40+ 处，返回后
   寄存器整体错位（现场 `cause=0x14 pc=0`）。修：`LX_CFLAGS` 补
   `$(S3_LIBC_RENAME)`；新增 `LIBC_REDEF` 在链接前用
   `objcopy --redefine-sym` 把编译器自己生成的 `mem*` 指到 `rt/c6rt.c` 的
   call0 版；64 位辅助例程在 `port/s3/linux_abi.c` 给 call0 实现（纯 32 位
   半字运算）。交叉调用计数 142 → 0。
3. **进程表没内存**：测试给的 10 KB 堆小于一个进程槽（≈12.6 KB），
   `port_kmalloc(8192)` 必失败 ⇒ 32 KB `g_lx_heap`（`.bss` 末尾到 `.extheap`
   硬编码基址之间的空档，链接自检 `_bss_end < _extheap_start`）。
4. **`write ret=-14`（-EFAULT）**：`port_as_user_range_ok` 只认 4 KB 用户窗，
   而 M1 在内核上下文传的是 `.data` 里的字符串 ⇒ FLAT 语义写成“无 MMU、
   VA==PA，只挡 0/IROM/外设，接受整段 DRAM”。

构建陷阱（实测）：只改 `S3_CDEFS` 时 make 会复用旧对象（Makefile 的 wifi
段注释也写了这点），切配置必须 `rm -rf build/s3` 才是真重建。

### 7.3 M2 还要做的（明确未做）

- `port/s3/linux_asm.S` 的 Xtensa `syscall` 陷阱帧（保存 `a0..a15`、从 `a2`
  指向的 `LxCall7` 填 `LxRegs`、`retw` 回客机）与 `PS.UM` 的进入/退出 ——
  这是“内核上下文自测”与“真用户态客机”的分界。
- `abi/xtensa-linux/lx_abi.h`（`LxCall7` + `lx_syscall7`）、`tests/s3/hello_user.c6`
  客机、`tools/embed-blob.py`。
- FLAT 镜像里 windowed 的 sha1/sha256/aes 仍引用 `__lshrdi3`（现在拿到 call0
  版）；M2 若要跑 wpa_crypto，需按调用方 ABI 分别包装。
- `port_as_user_range_ok` 按 VMA 收紧；32 KB 堆换成真正的 DRAM 预算；
  用户窗从 link.ld 正式划出（256 KiB，见 §4）。

## 8. 非目标（明确写死，避免过度承诺）

- 跑 x86_64 ELF 二进制（需要翻译器，不在本目标）。
- MMU 级隔离 / 多进程内存保护（S3 无 MMU）。
- 动态链接、libc ABI、glibc `.so`。
- 把 x86 的 `int 0x80` 换成 Xtensa 指令（入口绑定不同，ABI 语义相同）。
- `fork` 的 COW（v1 `-ENOSYS`；线性复制可作为下一步）。

## 9. 文件所有权

| 单元 | 文件 |
|---|---|
| 能力位/门禁 | `include/c6os/caps.h`、`Makefile`（`CAPS_S3`/`LINUX_ABI` 门禁、S3 linux 对象、`LIBC_REDEF`）、`tools/chk-caps.sh`、`include/c6os/config.h` |
| S3 端口（M1 已落地） | `port/s3/linux_abi.c`（FLAT 端口面 + `s3_linux_syscall` + call0 64 位辅助 + LX 堆） |
| S3 端口（M2） | `port/s3/linux_asm.S`（`syscall` 陷阱帧）、`port/s3/link.ld`（用户窗/段布局） |
| 客机 ABI 库（M2） | `abi/xtensa-linux/lx_abi.h`、`abi/xtensa-linux/lx_call.S`（或 `.c6` 内联汇编） |
| 客机程序（M2） | `tests/s3/hello_user.c6`、`tools/embed-blob.py` |
| 内核验收 main | `tests/t_s3_linuxabi.c6` |
| 描述符/文档 | `tools/c6os-arch/c6os-arch-esp32s3.mjs`、`tools/c6os-arch/esp32s3.test.mjs`、`docs/c6os-arch.md`、`docs/c6os-linux-abi.md`（FLAT 一节）、`docs/c6os-s3-linux-abi.md`（本文件） |