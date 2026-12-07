# x64lang 动态链接库 / 动态镜像支持（实测状态）

目标：让 `tools/x64-docker-guest.mjs` 能接受任意 x86_64 Docker 镜像（含
`PT_INTERP` + `DT_NEEDED` 的动态可执行文件），用 x64lang 把 main + 依赖
`.so` 一起 lift 成多模块 c6os wasm guest，页面可直接上传运行。

> **2026-12-07 实测结论：仍然不可运行。** 页面今天**不能**跑 Alpine 镜像自带的
> `/bin/busybox`。它卡住的**不是** loader（`AT_BASE=0` 的 prelude 根本没走到），
> 而是 x64lang 对**这一对真实二进制**的覆盖：第一个硬失败是 musl `libc.so` 里的
> 一条未建模 SSE2 转换指令，后面紧跟着 **DSO 侧的函数边界**问题（`libc.so` 的
> `.dynsym` 对 `memset` 只给 `st_size=0`，按"下一个 FUNC 行"切出来的边界落在
> `memset` 身体中间）。所有 transcript 见下，复现命令在 §6。

## 1. 实测输入与工具链

| 项 | 值 |
| --- | --- |
| 主程序 | `alpine:3.22` 的 `/bin/busybox`，808 712 B，sha256 `6dcd5f01…2fde1302`，`ET_DYN` PIE，`e_entry=0x6ed1`，`PT_INTERP=/lib/ld-musl-x86_64.so.1`，`DT_NEEDED=libc.musl-x86_64.so.1`，`DT_RELR` 200 B（1058 槽），`FLAGS_1=NOW PIE`，`.dynsym` 382 个 FUNC 里 **375 个 `st_size=0`** |
| 依赖 DSO | 同一镜像的 `libc.musl-x86_64.so.1`（= `/lib/ld-musl-x86_64.so.1`），662 120 B，sha256 `6600020a…cb067552`，`SONAME=libc.musl-x86_64.so.1`，`DT_RELR` 48 B（82 槽），`.text` = `0x14080..0x6adfb`（355 707 B；`.text`+`.plt` 共 92 101 条指令，`objdump -d` 计数），`.dynsym` 1613 个 FUNC 里 **32 个 `st_size=0`**（含 `memcpy`/`memmove`/`memset` 与整族 `*l` 长双精度函数） |
| lifter 树 | `/tmp/base-x64lang` 的副本（无 git 历史），lifter 源在 `/tmp`，**不在本仓库编译** |
| c6c | `/home/winger/.local/bin/c6c`（任务简报里的 `/home/winger/bin/c6c` 在这台机器上不存在；`build.sh` 的默认值是 `/media/winger/_dde_data/superc/c6c/build/c6c`，也可以直接用，本次实测用的是前者） |
| 产物 | `build/x64lang` 14 576 902 B，sha256 `d258c84c…ee58bb22` |

`/tmp/base-x64lang` 快照里 **stripped-entry 与 lift-opcode-gaps 已经在了**
（`patch --dry-run` 对这两个文件报 "Reversed (or previously applied) patch
detected"），DT_RELR 只在 `elf.c6` 里解析 tag、仍然 `return err(RELR, "DT_RELR is
not supported")`，所以必须打补丁重建：

```sh
cp -a /tmp/base-x64lang /tmp/dynl/clean && rm -rf /tmp/dynl/clean/build
cd /tmp/dynl/clean
P=<repo>/tools/x64lang/patches
for n in dt-relr identity-syscalls jump-table softmmu-ceiling-windows tests-dt-relr-cache; do
    patch -p1 --no-backup-if-mismatch -i $P/$n.patch      # 5/5 干净应用
done
patch -p1 --no-backup-if-mismatch -i $P/tls.patch         # 源文件全干净；只有
                                                          # docs/m2-design.md 的 3 个 doc hunk 拒绝
C6C=/home/winger/.local/bin/c6c sh ./build.sh
```

补丁集判定（逐个 `--dry-run`，没有猜测）：

- **干净应用**：`dt-relr`、`identity-syscalls`、`jump-table`、
  `softmmu-ceiling-windows`、`tests-dt-relr-cache`；`tls`（12 个源 hunk 全过，
  只有 `docs/m2-design.md` 的 hunk #2/#5/#6 拒绝——纯文档，删掉 `.rej` 即可）。
- **快照里已有**：`stripped-entry`、`stripped-entry-original`、`lift-opcode-gaps`。
- **对这个快照不适用**（属于页面静态 guest 的那条补丁链，基线不同）：
  `argv-env`、`callseed`、`ctxswitch-setcontext`、`fault-signals`、
  `flat-call-stack`、`mremap`、`msg-sendmsg-recvmsg`、`preempt-sched`、
  `sigframe-rsp-parity`、`signal-engine`、`smp-threads`、`socketpair`、
  `sse-shufps`。

## 2. 补丁把哪些路真正打开了（都有 transcript 支撑）

- **DT_RELR：已解决。** 打了 `dt-relr.patch` 的 lifter 不再报 `DT_RELR is not supported`；主程序
  的 1058 槽和 libc 的 82 槽都被按 gABI 解成 `R_X86_64_RELATIVE` 行。
- **Stripped 入口：入口这一层已解决。** 不再报 `entry point is not the start
  of a sized function at 0x6ed1`；busybox 的 `e_entry=0x6ed1`、`DT_INIT`、
  `INIT_ARRAY` 都靠 `stripped-entry.patch` 的合成种子过去了，lift 已经进到
  模块 1（libc）的内部函数——失败点从"主程序入口"移到了 **DSO 内部**。
- **SONAME / `DT_NEEDED`：不再是个障碍。** 不显式给 `--lib`，只给
  `--lib-path <dir>` 也能按 `DT_NEEDED` 名 `libc.musl-x86_64.so.1` 命中（该
  DSO 的 `SONAME` 与文件名一致）；失败点与显式 `--lib` 时逐字节相同。
- **TLS：补丁应用后整次 lift 没有出现任何 `TPOFF`/`TLS` 诊断，但运行期完全
  未验证。** 本次只跑过 §3 T1 这一条（libc 的 TLS 相关代码根本没到发射阶段），
  所以 `fs` base、每模块 `PT_TLS` 镜像、TLSDESC 是否正确**没有证据**，"补丁之后
  TLS 不再是拦路虎"这句话今天不能写。

## 3. 第一个真实阻塞（逐条 transcript）

**T1 —— 用 §1 的补丁集，第一条命令就停在这里（exit 1）：**

```
$ build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
      --lift-all --soft-mmu -o /tmp/dynl/busybox-dyn.ll
x64lang: /tmp/dyn/busybox: unsupported 0xf2 prefix at 0x00000000110549a1 [f2 48 0f 2d] in llrint
```

`0x110549a1` = 模块 1（libc，窗口基址 `0x10000000`）+ `0x549a1`，正是
`readelf -s` 里的 `llrint`（`st_size=6`）：`cvtsd2si rax, xmm0`。解码器只实现了
截断版 `cvttsd2si`（`f2 0f 2c`），没有实现四舍五入版 `cvtsd2si`（`f2 0f 2d`）与
`cvtss2si`（`f3 0f 2d`）。整个 DSO 里这类指令只有 **4 条**（2 条 `cvtsd2si`、
2 条 `cvtss2si`）。

**T2 —— 在 scratch 树里补上 `cvtsd2si`/`cvtss2si`（`f3/f2 0f 2d` 路由到既有 SSE
表，lower 复用 `cvtt*` 的饱和选择并先走 `llvm.roundeven`）之后，下一条缺口：**

```
x64lang: /tmp/dyn/busybox: libc.musl-x86_64.so.1: synthesized seed
  sub_0000000011046841 at 0x0000000000046841 in .text does not decode at
  0x0000000000046991 [66 0f 14 d2 48 85 ed 75]: unsupported two-byte opcode 0x0f 14
```

`66 0f 14` = `unpcklpd`（SSE2 packed unpack），DSO 里 7 条（另有 `pshufd` 1 条、
`orpd` 5 条、`andnpd` 5 条、`andnps` 4 条同属未建模的位运算/洗牌族）。

**T3 —— 把 `--lift-all` 的 survey skip 放宽到整个 0f map 之后，第一个硬错误是
x87 长双精度，而且它来自一条 `st_size=0` 的导出：**

```
x64lang: /tmp/dyn/busybox: libc.musl-x86_64.so.1: zero-sized logl at
  0x00000000000549ed in .text does not decode at 0x00000000000549ed
  [d9 ed db 6c 24 08 d9 f1]: x87 fld constant (d9 e8..ed: fld1/fldpi/...) is not in
  this subset at 0x00000000000549ed [d9 ed]
```

`d9 ed` = `fldln2`、`d9 f1` = `fyl2x`。模型里**没有 x87**，所以这一整族只能
survey-skip；但 `logl` 是 `.dynsym` 的 **zero-sized 导出**，走的是
`lf_bound_zero_text_entry` → `lf_bound_linear(..., gap=0)`，**没有 skip 通道**，
所以它是硬错误。libc 的 `.text` 里 x87 指令共 **3 438 条 / 66 个 mnemonic**
（`fldt` 634、`fstpt` 324、`fstp` 316、`fxch` 301、`fmul` 249、`faddp` 200 …）。

**T4 —— 在 scratch 里把 zero-sized 符号体也接上 skip 之后，边界问题露出来：**

```
x64lang: /tmp/dyn/busybox: libc.musl-x86_64.so.1: synthesized seed
  sub_000000001101408c at 0x000000000001408c in .text runs past its decode cap
  0x0000000000014096 [e8 9d 4c 02 00 31 c0 e8]
```

种子 `0x1408c` 只有 10 字节上限，因为 `.dynsym` 里下一条 FUNC 在 `0x14096`。

**T5 —— 再放宽 cap 之后，结构性问题被指名：**

```
x64lang: /tmp/dyn/busybox: libc.musl-x86_64.so.1: function
  0x0000000011064d54..0x0000000011064de8 partially overlaps
  0x0000000011064c90..0x0000000011064dcb
```

`0x64c90` = **`memset`**（`st_size=0`），它真实的体到 `0x64dcb`（`memset+0x90`
即 `0x64d20` 的长度分支 + `ret`），而下一条 `.dynsym` FUNC 是 `mkdtemp`
（`0x64d54`，`st_size=148` → 到 `0x64de8`）。**`libc.so` 的 `.dynsym` 不是函数
边界表**：32 条 `st_size=0` 的 FUNC 里就有 `memcpy`（`0x64c39`，真实体 = `0x64c39..0x64c6b`，50 B）、
`memmove`（`0x64c6b`）、`memset`（`0x64c90`）——每个程序都要用的三个函数恰好
在这条规则下被切错。

## 4. 文档原先列的六个候选：实测判定

| # | 候选阻塞 | 实测结论 |
| --- | --- | --- |
| 1 | DT_RELR | **已解决**（`dt-relr.patch`；1058 + 82 槽都过了） |
| 2 | stripped 种子 | **入口解决、DSO 侧没解决**：`e_entry` 过了，但"下一个 FUNC 行 = 边界"这条规则在 musl `libc.so` 上切错（T5，`memset`）——**这就是今天的第一个结构性阻塞** |
| 3 | TLS / `TPOFF` | 补丁干净应用，lift 全程无 TLS 诊断；**运行期未验证**（没走到） |
| 4 | musl 动态启动 prelude（`AT_BASE=0`） | **完全没走到**；没有任何证据说明它现在是拦路虎 |
| 5 | SONAME 匹配 | **不再是问题**（`DT_NEEDED` 名 = `SONAME` = 文件名，`--lib-path` 直接命中；失败点不变） |
| 6 | IFUNC / symbol versioning / glibc | 没走到；glibc 仍按原设计不可达（IFUNC + versioning 未实现） |

按发生顺序，**第一个**硬失败是 T1 的 `cvtsd2si`（4 条指令，几十行就能建模）；
但把它修完并不够：T2→T3→T5 才是真正的工作量所在，而且 T5 落在
`memcpy`/`memset` 这条**必用路径**上，不能靠 skip 绕开。

## 5. 下一步（含尺寸）

1. **SSE2 转换/洗牌族**：`cvtsd2si`/`cvtss2si` 4 条（decode + lower，形态与
   现有 `cvtt*` 相同，约 40 行，可复用饱和 + `roundeven` 路径）；
   `unpcklpd`/`unpcklps` 7 条、`pshufd` 1、`orpd` 5、`andnpd` 5、`andnps` 4
   （`shufflevector` / 位运算，各约 40 行）。做完这些，T1/T2 那一层消失。
2. **zero-sized 符号体的 survey 通道**：`lf_bound_zero_text_entry` 目前传
   `gap=0`，所以 `--lift-all` 也救不了 `logl` 一类。把 `SkipGap` 接进去（本次
   在 scratch 里就是这么验证的：3 处调用点 + 记录 skip，约 30 行），x87 长双精度
   族（3 438 条 / 66 mnemonic）才可能被登记成 reason-4 trap 而不是硬失败。
3. **DSO 函数边界（关键，不是小活）**：`libc.so` 的 `.dynsym` 对
   `memcpy`/`memmove`/`memset` 等 32 个导出给 `st_size=0`，下一条 FUNC 行切在
   `memset` 体内。可选路线：(a) DSO 里对 zero-sized 导出改用"解码到支配所有分支
   目标的终止指令 + 允许越过下一条 FUNC 行直到终止"（与 `LF_BOUND_SYNTH` 的
   `need` 规则同源，但必须与重叠检查协调）；(b) 用 `.gnu_debuglink`
   （`ld-musl-x86_64.so.1.debug`，见 libc 的 `.gnu_debuglink` 段）在镜像外补符号
   表——Alpine 的 `-dbg` apk 里有，本机离线没有。路线 (a) 才是"任意镜像"解法，
   也是本条文档下一阶段的主体。
4. 以上都过了，才轮到 `AT_BASE=0` prelude、`__libc_start_main` 的 auxv/TLS/RELRO
   约定、IFUNC、versioning——**今天对它们没有任何实测结论**。

## 6. 复现命令

```sh
# lifter（§1）：
cp -a /tmp/base-x64lang /tmp/dynl/clean && rm -rf /tmp/dynl/clean/build && cd /tmp/dynl/clean
for n in dt-relr identity-syscalls jump-table softmmu-ceiling-windows tests-dt-relr-cache tls; do
    patch -p1 --no-backup-if-mismatch -i <repo>/tools/x64lang/patches/$n.patch
done
C6C=/home/winger/.local/bin/c6c sh ./build.sh

# 动态 lift（T1，exit 1）：
build/x64lang /tmp/dyn/busybox --lib /tmp/dyn/libc.musl-x86_64.so.1 \
    --lift-all --soft-mmu -o /tmp/dynl/busybox-dyn.ll
```

给 `x64lang` 加 `--stats` 也不会更早失败：T1 是解码/发射阶段的硬错误，没有 IR
产出（`/tmp/dynl/busybox-dyn.ll` 不存在）。

## 7. M2 正面对照（机制仍然成立，别混为一谈）

手工构造的动态对（`dmain` ET_DYN + `PT_INTERP` + `NEEDED libfoo.so`，
`libfoo.so` 导出 `foo`）经 `--lib libfoo.so --lift-all --soft-mmu` →
modules=2、relocs=1、exports=1，wasm 在真实 Node host 上 exit 0、stdout 15 字节
逐字节一致。**M2 的多模块机制成立**（lift exe+DSO、跨模块符号解析、无 loader
运行）；本期实测只说明：**真实 Alpine 的 `/bin/busybox` + musl `libc.so` 还配不上
这套机制**，因为 DSO 的代码/边界还没被模型覆盖。

## 8. 分阶段（更新状态）

1. **DT_RELR 支持** — 完成（§2）。
1b. **Stripped ELF 入口** — 入口完成；**DSO 侧边界未完成**（§3 T5、§5.3）。
1c. **SSE2 转换/洗牌覆盖 + zero-sized 体的 skip 通道** — 未完成（§5.1、§5.2）。
2. **静态多 DSO 启动验证** — 阻塞在 1b/1c；`busybox echo hello` / `--list` /
   `sh -c 'echo hi'` / `df -h` 一次都没跑到，`x64_last_trap` 也就无从谈起。
3. **Docker 动态镜像管线** — 未开始，`tools/x64-docker-guest.mjs` 今天仍拒绝
   `PT_INTERP`（拒绝信息已按本文件改写为引用"实测第一阻塞"，不再给泛泛的
   "no loader" 警告）。
4. **运行时补齐** — 未开始。
5. **页面/固件集成** — 未开始；**页面今天不能运行镜像自带的 `/bin/busybox`**，
   也没有生成过动态 guest wasm。

## 9. 验收命令（草案；在 §5 完成前不可达）

```sh
node tools/x64-docker-guest.mjs alpine:3.22 --exe /bin/busybox \
     --out /tmp/busybox-dyn.wasm --json
GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
```

## 10. 风险

- 真实 DSO 的代码覆盖是多轮工作：musl libc 的 `.text` 有 92 101 条指令，其中
  x87 3 438 条按设计不入模型；IFUNC/versioning 仍未动。
- 函数边界规则一改，静态镜像的既有诊断/产物就可能变——必须钉住"未受影响镜像
  逐字节相同"的门。
- 动态镜像的 rootfs 仍需随固件提供（`.c6img.gz`），否则运行时缺库。