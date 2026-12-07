# x64lang patch chain — order, pinned outputs, verification

本文件只记"怎么把这堆补丁变成一棵能验的树",目标是任何人照着跑都能得到同一串数字。
补丁本体在 `tools/x64lang/patches/`,每个补丁的**为什么**写在
`docs/x64lang-direct-d3-plan.md`(D3/D5)、`docs/x64lang-s5-tcb-argv-plan.md`(S5)、
`docs/c6c-runtime-free.md`(c6c 分配器)里,这里不重复。

## 1. 应用顺序（`patch -p1`，严格按此序）

从 lifter `main` `51efc9f` 的全新副本开始：

```
d3-s1-libs            d3-s2-modules         d3-s3-relocs
d3-s4-xadd            d3-s4a-f2xm1          d3-s4a-fix-tests
d5-s0-data-carve      d5-s1-memory          d5-s2-code-chunks
d5-s2-block-pool      d5-s3-plan            d3-s5a-tcb
d3-s4c-fpatan         d5-s5-heap-ownership  d3-s4a2-frndint
d3-s5b-lea-reach      d3-s5c-loader-seed    d3-s5d-relative-reach
d3-s5e-tcb-rest       d3-s4b-fyl2x          d3-s5f-push-mem
d3-s4a2-exact         d3-s5g-cmov-width
```

**这 23 片是一条链**；`patches/` 目录里另有 27 个更早的补丁（`tls.patch`、
`signal-engine.patch`、`smp-threads.patch` 等），它们属于别的基线、**不在本链**，
不要按文件名排序一股脑地贴。

顺序不是审美：`d3-s4a-fix-tests` 依赖 `d3-s4a-f2xm1` 已经让 `d9 f0` 可 lift；
`d3-s5f-push-mem` 必须在 `d3-s4b-fyl2x` 之后（两者都在 `lower.c6`，且 S5f 是
`wl_push` 的语义修复，晚落能让 `--survey` 与语料对照更干净）；`d3-s4a2-exact` 原本
是对着更早的树写的，与 `d3-s4b-fyl2x` 有 7/10 hunk 文本重叠（加法式），已重构成
在 `d3-s5f-push-mem` **之后**干净应用的形式——它必须留在这个位置。新增补丁一律
**追加在末尾**，并在这里加一行，不要插队。

`d3-s5g-cmov-width` 曾在这个位置排队，已落库并进链；`d3-s4b2-fyl2xp1-singular`
（`xb_fyl2xp1` 的 `x = -1` 奇异分支，语料第 847 行）也已按"追加"规则续在它之后，
成为本链第 24 片——它**对静态产物不可见**（静态 busybox 里 0 个 `fyl2xp1` 站点，
静态 sha 不变），能证明它的只有动态真实对与 876 行语料，见 §3 的注。

## 2. 构建

```sh
C6C=/tmp/c6v/superc/c6c/build/c6c-v2 PATH=/usr/bin:/bin sh build.sh
```

`C6C` 必须是带真实分配器的那版 c6c（`superc` 仓 `eae0b7d`，
见 `docs/c6c-runtime-free.md`）；用旧 c6c 构建会把"峰值 RSS"这件事测成假的。

## 3. 钉住的值（改了就说明有东西动了，必须解释）

| 项 | 值 |
|---|---|
| 静态单模块产物 | `42,203,967` B |
| 静态产物 sha256 | `45e9b643f42c32ec3dc87165d4ca6fca39e2085fe4216077de4638de71560f17`；沿革：S5g 之前 42,202,113 B / `7a6530ed…`（S5f 的重排），再之前 42,202,113 B / `fb2f5fa3…` |
| `--stats` | 5 行，只有 `bytes=` 随产物大小走（`funcs=3921 … bytes=42203967 … unsupported_insns=0`） |
| guest `busybox --list` | `2,777` B、exit 0、字节不变（S5f/S5g 两次都验过） |
| 峰值 RSS（静态 `--list`） | `98.7 MiB`（646.6 → 98.7 的收敛见 `docs/x64lang-lifter-memory.md`） |
| S3 fixture | `7,358` B、exit 7、stdout `42\n` |
| 动态真实对（镜像自带 busybox + libc） | `--survey refused=0`；lift `unsupported_insns=0`，产物约 30.5 MB（S4a′ 之后） |

产物 sha 变化不一律是回归，要按"谁动了什么"读：

- **S5f**（`wl_push` 读序）只改语义，大小与 `--stats`/`--list` 不变 —— sha 变是重排。
- **S5g**（`cmovcc` 两臂都写）是真改了发射：`+1,854` B，可以逐笔对上（526 个 cmov
  站点：313 r32 / 213 r64、361 个函数、643 次调用、618 个 3 字节站点）。
- **S4b2**（`fyl2xp1` 的 `x = -1` 分支）**静态侧一个字都不该变**：`objdump -d` 里静态
  busybox 的 `fyl2xp1` 站点数为 0，所以静态产物仍是 `42,203,967` B / `45e9b643…`。
  这一片若让静态 sha 动了，说明改到了别的路径，是真回归。

## 4. 四条硬闸（每次落补丁都跑）

```sh
# 1) 静态产物 + 形状
build/x64lang /tmp/bb/busybox --argv busybox,--list --soft-mmu -o /tmp/bb.wasm
sha256sum /tmp/bb.wasm ; stat -c%s /tmp/bb.wasm

# 2) 405 applet 逐字节
X64LANG_BIN=build/x64lang node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8

# 3) 单测（c6c -test）
for m in wasm/module wasm/lower wasm/blocks wasm/encode wasm/flags wasm/alu lift link decode elf; do
  $C6C -I src -test src/x64/$m.c6 | tail -1
done

# 4) 语料（x87 的 0-ULP oracle）
node tools/x64lang/x87-golden.mjs check --vectors tools/x64lang/x87-golden.json --got <yours>
node tools/x64lang/x87-exact-golden.mjs check --vectors tools/x64lang/x87-exact-golden.json --got <yours>
```

另外两个**不是**本链owner的既有红灯，不要追：`make check-wasm-provenance` 在 `main` 上就红；
`check-pipe2` 需要 API key。

## 5. 动态镜像这条线（目标本身）

```sh
# 真实镜像对：镜像自带 busybox + 镜像自带 libc，不重编任何源码
build/x64lang /tmp/dynroot/bin/busybox \
  --lib /tmp/dynroot/lib/libc.musl-x86_64.so.1 \
  --backend=direct --soft-mmu -o /tmp/dyn.wasm --stats
```

`--survey` 的 `refusal x87=` 是这条线的进度表：`9`（S4a 之前）→ `7`（S4b 之后）→
`2`（S4a′ 四条之后）→ `0`。每一步的"墙"记在 `docs/x64lang-s5-tcb-argv-plan.md` §3.4。

四条命令的验收闸是 `tools/x64lang/s5-four-commands.mjs`（`--self-test` 不需要 guest，
`--firmware <c6os-x64-alpine-image/1|/2>` + `--guest <wasm>` 需要）。它比较的是**镜像自己的
busybox**，所以探针/静态产物只能拿到 `FAIL` 并说明原因，不是工具坏。

页面侧同一份产物走 `c6os-x64-alpine-image/2`（`modules[]` + 条目），页面接受 `/1` 与 `/2`
（`docs/x64lang-dynamic-linking.md` §12.5），上传入口是页面上的 firmware 框。