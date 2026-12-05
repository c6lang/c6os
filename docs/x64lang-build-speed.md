# x64lang 构建提速：对象缓存 + 并行拆分（实测）

页面两个客户机（BusyBox shell guest、uya-agent TUI 模块）的构建慢在**提升后的
LLVM IR 太大**：shell 的 `busybox-argv.ll` 是 103 MB，agent 的
`uya-agent-hostargv.ll` 是 **1.16 GB**（7875 个函数、81.5 万条指令）。一条
`clang --target=wasm32 -Oz ... big.ll runtime.c mmu.c -o out.wasm` 会把整份 IR 的
`-O` 流水线重跑一遍，所以改 `x64_runtime.c` 一行和冷构建一样贵（几分钟到几十分钟）。

工具：[`tools/x64lang/build-guest-fast.sh`](../tools/x64lang/build-guest-fast.sh)
（`--help` 是本文的用法摘要），计时器
[`tools/x64lang/mtime.py`](../tools/x64lang/mtime.py)（本机发行版没有
`/usr/bin/time`，它同时报"最大单进程 RSS"和"整棵进程树 RSS 之和"）。

## 结论（先看这里）

| 场景 | 之前 | 现在 | 提速 |
| --- | --- | --- | --- |
| shell：只改 `x64_runtime.c` 后重建 | 212–254 s（单发） | **0.9 s**（`--no-post-opt`）/ **5.0 s**（默认，含 post-opt 4.5 s） | ~42–230× |
| agent：只改 `x64_runtime.c` 后重建 | ~49 CPU-min（单发推算） | **4.5 s** / **46.7 s**（含 gzip + post-opt）；其中 3.5 s 是给 1.16 GB IR 取 sha | ~60–650× |
| agent：IR 变了要冷构建 | ~49 CPU-min 墙钟（单线程） | **708 s（11.8 min）**（`--split 16`） | ~4× |
| x64lang 编译器本身（c6c） | —— | **0.8 s** / 130 MB | 不是瓶颈 |

- **选型 `-O1`**：在提升后的 IR 上 `-O1` 与 `-Oz` 产物只差 **+1.07 %**
  （10,062,572 vs 9,956,272 B），却快 **42 s**（212 s vs 254 s），RSS 相近。
  `-O0` 快（62 s）但产物大 3.84×，而且**内存更差**（4.4 GB vs 3.2 GB）。
- **大 IR 用 `--split`**（`opt -module-summary` + `llvm-split` + 并行 `clang -c` +
  `wasm-ld`）：shell 103 MB 从 212 s 降到 **41 s**（不加 post-opt）/ **74 s**
  （走完整规范流水线），峰值内存 3.2 GB → 1.0 GB。
- **产物可以逐字节复现**：缓存路径 + clang 的 post-link `wasm-opt` 段，与单发
  `clang -O1` 的产物 **sha256 完全相同**（`e17a82e4…`，见 §2.2）。拆分 + post-opt
  后尺寸只比单发大 **0.04 %**。
- **编译器构建不是瓶颈**：`build.sh` 一条串行 c6c 命令编译 10 个 `.c6` 只要 0.8 s，
  拆 `.o` / 加并行没有收益。

## 1. 为什么慢、为什么能缓存

1. **clang driver 本来就是"逐 TU 编译 + `wasm-ld` 链接"**。`clang ... a.ll b.c c.c
   -o out.wasm` 先把三个输入各编成一个临时 `.o`，再调 `wasm-ld`，最后**对 wasm
   目标再补一遍 post-link `wasm-opt`**。所以"整份 1.16 GB IR 的 `-O` 流水线"其实
   就是**一个 TU 的编译**，可以整体缓存成 `.o`；改小 C 文件时只重编那两个 C、重链一次。
2. **单发 `-O` 代价对模块大小超线性**：shell 103 MB → `-Oz` 254 s / 3.2 GB；agent
   1.16 GB → 实测 CPU 总量 **2943 s（49 CPU-min）**，单进程峰值 12.8 GB。
3. **post-link `wasm-opt` 是流水线的一部分**（`clang -### … -o out.wasm` 的最后一行）：

   ```
   "/usr/bin/wasm-ld-19" … "/tmp/busybox-argv-5cf98d.o" … -o "out.wasm"
   "/usr/bin/wasm-opt" "out.wasm" "-O1" "-o" "out.wasm"      # 只有 -O1/-O2/-Oz 有
   ```

   `-O0` 没有这一段，`-c` 也没有（`clang -### … -c` 出现 0 次 wasm-opt）。漏了它，
   产物会留下 ~44 KB 的 name section、代码大约 **+7 %**——这就是最初"缓存路径比单发
   大 7.8 %"的全部原因。所以 `build-guest-fast.sh` 默认带 `--post-opt` 复现这一段，
   只在"只要快"的迭代里用 `--no-post-opt`。

## 2. 实测数据

测试机：44 核 / 62 GB RAM / 62 GB swap，clang 19.1.4（LLVM 19），binaryen 120。
重活串行跑（一次一个），每次开跑前记录可用内存；个别条目有并发的单线程
`wasm-opt` 基准在跑，已在表里注明。

### 2.1 shell IR：优化级别扫描（`busybox-argv.ll`，103,144,460 B，pre-asyncify）

命令与 `build-shell.sh` 完全一致，只改 `-O` 级别。注意这些**单发**墙钟里已经包含
各自的 post-link `wasm-opt`（`-O0` 没有）。

| 级别 | 墙钟 | 单进程峰值 RSS | 输出 | 相对 `-Oz` |
| --- | --- | --- | --- | --- |
| `-O0` | **62.2 s** | 4445 MB | 38,277,440 B | 3.84× 大 |
| `-O1` | **212.0 s** | 3246 MB | 10,062,572 B | +1.07 % |
| `-O2` | 219.9 s | 3174 MB | 10,061,734 B | +1.06 % |
| `-Oz` | **254.2 s** | 3163 MB（树 3235 MB） | 9,956,272 B | 基准 |

`-O1` 与 `-O2` 的产物几乎一样大（差 838 B）而 `-O2` 还慢 8 s；`-O0` 的 RSS 反而最高。
**`-O1` 是拐点。**

### 2.2 shell IR：并行拆分（同一份 IR，`-O1`）

`opt -module-summary` → `llvm-split -j 8` → 8 份 `.bc` 并行 `clang -c` → `wasm-ld`。

| 方式 | 墙钟 | 单进程峰值 RSS | 输出 | 相对单发 `-O1` |
| --- | --- | --- | --- | --- |
| 单发 `-O1` | 212.0 s | 3246 MB | 10,062,572 B | 基准 |
| `--split 8`（不加 post-opt） | **41.1 s** | 1023 MB | 10,835,428 B | +7.7 % |
| `--split 8`（默认带 post-opt） | **74.2 s**\* | ~1.6 GB（树） | 10,067,099 B | **+0.04 %** |

\* 这一条跑的时候后台还有一个单线程 `wasm-opt` 基准，8 路并行编译被拖慢；空闲时
分片编译约 32 s（与 41.1 s 那次同量级）。

拆分把 CPU 总量也略降（放弃跨分片内联反而省了工作），墙钟 ~3–5×、峰值内存 3×，
**post-opt 之后尺寸代价几乎为零**。功能验证：`tests/fixture-argv-test.mjs` 通过
（`PASS: shell builtin argv/environ -> module host argv imports`）。

**逐字节复现**（同一输出名）：

```
# 单发 clang（2.1 的 -O1 行）                busybox-O1.wasm          10,062,572 B
# build-guest-fast.sh --opt O1（缓存命中）  eq/busybox-O1.wasm       10,062,572 B
e17a82e46334b1b4f9b20c1b70653f59ea098c5bab22d70e1ef15794d46ea195  （两者相同）
```

### 2.3 agent IR（`uya-agent-hostargv.ll`，1,162,354,263 B）

单发 `-Oz` 在本机已知 **>38 min / 24 GB**（旁边有 29 GB 常驻进程，可用内存只剩
~2 GB 时在 swap 上抖动，被中止）。因此 agent 走 `--split 16`：

| 阶段 | 墙钟 | 产物 | 说明 |
| --- | --- | --- | --- |
| `opt -module-summary` | 132 s | 355,514,008 B `.bc` | summary 索引 |
| `llvm-split -j 16` | 116 s | 16 份 `.bc` | 跨分片符号外置化 |
| 运行时 C（2 个 TU） | 1 s | 357 KB | `-DX64_HOST_ARGV` |
| 并行编译 16 份 | **453 s** | 189.8 MB `.o` | 16 并发 |
| `wasm-ld` 链接 | **1 s** | 132,005,521 B | 16 个 `.o` + runtime |
| `gzip -9` | 5 s | 11,367,860 B | 交付的 `.gz` |
| **合计** | **708.8 s（11.8 min）** | | CPU 2942.7 s；单进程峰值 12,831 MB；整树峰值 **27,409 MB** |

- 拆分后**每份变小，但总内存由并发数决定**：16 并发时整树峰值 26.8 GB、单片最坏
  12.5 GB；`--jobs 8` 约 15 GB，`--jobs 4` 约 10 GB。
- CPU 总量 2943 s ≈ 单发 `-O1` 的推算值（212 s × 1116/103 ≈ 2300 s，`-Oz` 约
  2940 s），墙钟却从"几十分钟"降到 11.8 min。
- 分片不均衡：最慢的分片单独就要 6+ min、峰值 12.5 GB——**墙钟由最慢分片决定**。
- **post-opt 单独计**：`wasm-opt 132 MB -O1` 用 **36.6 s / 2.8 GB**，把 raw 从
  132,005,521 B 压到 **122,291,830 B（−7.4 %）**，但 `.gz` 从 11,367,860 B
  **涨到** 12,229,980 B（−7.4 % raw / +7.6 % gz）。页面发的是 `.gz`，所以 agent
  交付用 `--no-post-opt` 那一版更划算（也更适合增量迭代）。

两个产物（都在 `/tmp/buildspeed/`，`--split 16 --opt O1`，runtime = 打完
`X64_HOST_ARGV` 补丁的 `argv-env/x64lang/wasm`）：

| 产物 | raw | `.gz` | sha256 |
| --- | --- | --- | --- |
| `uya-agent-hostargv-fast.wasm`（`--no-post-opt`，**推荐**） | 132,005,521 | 11,367,860 | `d2a22d23a2f02769b7573aead3d76810d5789ccdeec449fc0da8c9f022af5ddd` |
| 同上 `.gz` | | | `c7f1c7a87da6fcdf4f9dba937a8f10ba47eaf6748ef9b5f5956fcc6406c605f4` |
| `uya-agent-hostargv-fast-opt.wasm`（默认 post-opt） | 122,291,830 | 12,229,980 | `185576ade3867ce51ea3036392bd693b84afdc6ce79d3354d0bd1c9dd63d01dd` |
| 同上 `.gz` | | | `2086fa788bde5fefe27619ddb30c15cbb342b55ff967c99887cb3c63d34de3e6` |

参考：旧 baked-argv 产物 raw 115,719,512 B / `.gz` 11,267,624 B，44 个 export 与本
产物**集合完全相同**；import 从 1 条（`linux.syscall`）变成 5 条
（`linux.syscall` + `env.__x64_host_argc/envc/arg/env`），即本任务要的 host argv 形态。

### 2.4 `wasm-opt --asyncify`（shell 的第三段）

同一输入 `busybox-O1.wasm`，只换 `-O` 级别，`--pass-arg=asyncify-imports@env.__x64_host_fork`
不变：

| 级别 | 墙钟 | 单进程峰值 RSS | 输出 |
| --- | --- | --- | --- |
| `-O1 --asyncify` | **299.8 s** | 2383 MB | 10,668,911 B |
| `-O2 --asyncify` | 324.4 s | 2391 MB | 10,668,281 B（ship 产物用的级别） |

两者尺寸只差 **630 B（0.006 %）**，`-O1` 快 24.6 s；asyncify 的开销主要在
`--asyncify` 本身（~5 min），`-O` 级别几乎不影响结果。**shell 的 asyncify 段可以用
`-O1`**（`build-guest-fast.sh --asyncify` 默认就是 `-O2`，要省这 25 s 就加
`--asyncify-level O1`；与现有 ship 产物保持完全一致则留 `-O2`）。

### 2.5 x64lang 编译器（c6c）

```
cd <x64lang>; C6C=…/c6c ./build.sh
```
**0.8 s / 130 MB / 14,978,696 B 产物**（10 个 `.c6`，43926 个符号）。一条串行 c6c
调用足够；`c6c -c` 拆 `.o` 并行没有收益。

## 3. `tools/x64lang/build-guest-fast.sh`

```sh
# agent：增量（缓存命中只重编 runtime C + 重链；要发 .gz 就加 --gzip）
tools/x64lang/build-guest-fast.sh --ir uya-agent-hostargv.ll --out uya-agent.wasm \
    --agent --opt O1 --split 16 --jobs 8 --no-post-opt \
    --runtime-dir <tree>/wasm --cache-dir ~/.cache/x64lang-wasm --gzip

# agent：IR 变了要冷构建（第一次，或 --force），要规范产物就去掉 --no-post-opt
tools/x64lang/build-guest-fast.sh --ir uya-agent-hostargv.ll --out uya-agent.wasm \
    --agent --opt O1 --split 16 --jobs 8 --runtime-dir <tree>/wasm --gzip

# shell guest（fork + asyncify）
tools/x64lang/build-guest-fast.sh --ir busybox-argv.ll --out busybox.wasm \
    --opt O1 --asyncify --gzip
```

阶段（每段打印墙钟、是否缓存命中、产物大小）：

1. `hash ir` —— `.ll` 的 sha256（1.16 GB 约 3.5 s，是增量构建里最"贵"的一步）；
2. `compile x64_runtime.c` / `x64_mmu.c` —— 按内容 sha 缓存，改了就重编（秒级）；
3. `compile ir`（不拆分）或 `opt` + `llvm-split` + `compile parts`（`--split N`）；
4. `link (wasm-ld)` —— 与单发完全相同的 `-Wl,--export*` 集合；
5. `post-opt` —— 复现 clang 的 post-link `wasm-opt <out> -O<level> -o <out>`（`-O0`
   或 `--no-post-opt` 时跳过）；
6. `asyncify`（`--asyncify`）与 `gzip -9`（`--gzip`）。

**缓存**：`$X64LANG_CACHE`（默认 `${XDG_CACHE_HOME:-~/.cache}/x64lang-wasm`）。键 =
`.ll` 的 sha256 + 编译器版本/`-O`/`-D`/profile/分片数的哈希盐；对象先写 `.tmp.$$`
再 `mv`，不会留下半个 `.o`。`--force` 强制重编。

**锁**：同一 cache 目录 `.build.lock` 上的 `flock`。默认**拿不到就以退出码 3 退出**
（不排队），避免两个大模块的 `-O` 同时跑把机器拖进 swap；`--wait` 改为阻塞等待。
锁随进程退出自动释放（已实测：持锁时另一个实例打印 `cache lock busy` 并返回 3）。

## 4. 内存指引（重要）

1. **一次只跑一个重活**。本机教训：1.16 GB IR 的 `-Oz` 单发要 24 GB+；旁边再有一个
   29 GB 常驻进程时可用内存只剩 ~2 GB，构建变成 swap 抖动（38 min 没结束）。
2. **`--split` 的总内存 ≈ `--jobs` × 单分片 RSS**，不是模块大小。agent 实测单片
   最坏 12.5 GB、典型 1–2 GB；`--jobs 8` 约 15 GB，`--jobs 4` 约 10 GB。
3. 增量构建只要几百 MB（agent 重链实测 456 MB / 2.8 GB 是 post-opt 那一步）。
   只有"IR 变了 / `-O` 级别或分片数变了"才回到冷构建。
4. 缓存体积：agent 一份 ≈ 189.8 MB 对象 + ~340 MB 分片 `.bc` + 355 MB summary `.bc`
   （约 0.9 GB）；shell 一份约 40 MB。换 profile 就是换一份。

## 5. 复现

```sh
# 计时（本机没有 /usr/bin/time）
tools/x64lang/mtime.py --label x --out out.wasm -- clang --target=wasm32 -Oz …

# 2.1 的扫描
for lvl in O0 O1 O2 Oz; do
  clang --target=wasm32 -$lvl -Wno-override-module -nostdlib \
    -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
    -Wl,--export=x64_runtime_abi -Wl,--export=x64_last_trap \
    -Wl,--export=x64_last_trap_module -Wl,--export=x64_last_trap_offset \
    -Wl,--export=x64_async_buf -Wl,--export=__stack_pointer \
    -Wl,--export-if-defined=x64_program_abi -Wl,--export-if-defined=x64_mod_names \
    -Wl,--allow-undefined -fno-builtin \
    -DX64_LINUX_ABI=1 -DX64_ENABLE_FORK=1 -DX64_SOFT_MMU=1 \
    busybox-argv.ll wasm/x64_runtime.c wasm/x64_mmu.c -o busybox-$lvl.wasm
done

# 看 clang 到底发了哪些作业（含 post-link wasm-opt）
clang -### --target=wasm32 -O1 … -o out.wasm
```

## 6. 已知限制与注意事项

- **逐字节比较必须同输出名**：`wasm-ld` 会把**输出文件名**写进 name 段（未 post-opt
  时可见），同一个输入换 `-o` 名字会产生差几个字节的产物。验证"缓存路径 == 单发"时
  两边输出名要一致（§2.2 的 `e17a82e4…` 就是这么得到的；agent 冷构建与缓存重链也
  同为 `d2a22d23…`）。
- **拆分不均衡**：`llvm-split` 按名字哈希分配，最慢分片决定墙钟（agent 实测单片
  6+ min / 12.5 GB）。想再快就加 `--jobs`（内存换时间）或换分片策略。
- **post-opt 对 `.gz` 不一定划算**：agent raw −7.4 %，`.gz` 反而 +7.6 %（页面发 `.gz`），
  而且每次重链多花 37 s；所以 agent 的日常迭代与交付用 `--no-post-opt`，需要 raw
  尺寸或与单发逐字节一致时再用默认。
- **agent 单发 `-O0/-O1/-Oz` 未跑完**：见 §2.3，数字来自 CPU 总量与 shell 的比例外推
  （单发 `-O0` 外推 ~50 GB RSS，本机必进 swap；单发 `-O1` 约 49 CPU-min，与并行验证
  互斥）。按任务书 `if memory/time allow` 跳过。
- **一个与构建无关的 lift 缺口**（实测 agent 测试时撞到）：`uya-agent --print-config`
  在 `environ` **非空**时 reason-4 trap（地址 `0x8837c0`/`0x884240`，落在提升出来的
  `__strncmp_sse2`（`0x8831c0`）内部——glibc 扫描环境变量时经 IFUNC 走进 `strncmp`，
  而该函数中间某个跳转目标在提升时没被发现）。这与 `-O` 级别、拆分、缓存都无关
  （失败是 guest 地址 dispatch 报出来的）：`argc=1/envc=0`（baked 默认）两轮正常、
  `smoke-shell-agent-node.mjs` 正常、`fixture-argv-test.mjs` 正常，只有"导出了环境
  变量再跑 agent"这一条会 trap。要让 `tests/agent-argv-test.mjs` 的三轮全绿，得先在
  x64lang 侧补这个提升缺口（构建侧已排除）。