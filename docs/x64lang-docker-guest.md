# 从 Docker 镜像构建 c6os wasm guest（x64lang）

状态：2026-12-08（D5：动态镜像默认构建）。工具 `tools/x64-docker-guest.mjs`
（本文件是它的说明）。

> 2026-12-07 校：§5 实测表和 §8 已知缺口里那两处 `divide error` 记录是当时的实测，
> A2（`div` 形态）现已按 `docs/parity.md` §9.2 关闭（`--backend direct` 405/405
> 逐字节一致）；本文没有重跑那两条命令。

一句话：给它一个 x86_64 Docker 镜像引用（或已导出的 rootfs / rootfs tar），
它解析/导出镜像 → 选中入口 ELF → 按入口形状分两条路：

- **静态入口**（无 `PT_INTERP`）：默认走 direct 直出
  `x64lang --backend=direct --soft-mmu --lift-all --argv …`，一条命令出
  `guest.wasm`（无 LLVM IR、无 wasm-ld）；`--backend=ir` 保留了旧的
  `--lift-all --soft-mmu` → `build-guest-fast.sh` 链接管线（逃生口/对照）。
- **动态入口**（有 `PT_INTERP` 或任何模块有 `DT_NEEDED`）：**不再拒绝**。
  工具在已导出的 rootfs 内解析 intepreter + `DT_NEEDED` 闭包
  （`tools/x64-docker-dynamic.mjs`），打印模块计划，然后**每个模块一个
  `.c6wasm`**：主程序 `--program-module`，每个 DSO `--module --rtld`，各自
  一个 4096 槽的函数表窗口。`--out` 是主程序模块（页面加载的入口），
  `--firmware` 写 `c6os-x64-alpine-image/2`，DSO 放在
  `/lib/c6os/<soname>.c6wasm`，页面 adapter 的
  `createModuleStore()`/`resolveInstalledModule()` 能按 SONAME 或路径取回。

同一次运行还能把同一 rootfs 打成页面可上传的 `.c6img.gz`。

两种静态后端的宿主契约都在本仓库：direct 产物自带地址空间（见 §3.1 窗口表），
IR 产物走 `x64_runtime.c` 的软 MMU。动态入口走的是模块契约（§2.1、§4.1）。

## 1. 用法

```sh
# 工作示例（静态 + 完全 stripped）：busybox:1.36.1-uclibc 的 /bin/busybox
# 既无 .symtab 也无 .dynsym，x64lang 从代码合成入口（编译器需要
# tools/x64lang/patches/stripped-entry.patch 与 lift-opcode-gaps.patch，见 §3）
node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc --exe /bin/busybox --no-pull \
	--out guest.wasm --gzip --firmware guest.c6img.gz \
	--x64lang <tree>/build/x64lang --runtime-dir <tree>/wasm

# 工作示例（静态未 strip）：rootfs 的入口是静态、带 FUNC 符号的 ELF（§3）
node tools/x64-docker-guest.mjs --rootfs /tmp/bb-rootfs --exe /bin/busybox \
	--out guest.wasm --gzip --firmware guest.c6img.gz

# 镜像引用 / URL / 本地镜像 / tar 四种输入，任选其一
node tools/x64-docker-guest.mjs ghcr.io/org/static-app:tag --exe /usr/bin/app --json
node tools/x64-docker-guest.mjs docker://alpine:3.22 --no-pull --dry-run
#   动态入口：打印模块计划（alpine 的 /bin/busybox + 符号链接的 musl libc = 2 个模块）

# 动态镜像的完整构建（每个模块一个 .c6wasm，外加 /2 固件）
node tools/x64-docker-guest.mjs alpine:3.22 --exe /bin/busybox --no-pull \
	--out guest.wasm --firmware guest.c6img.gz \
	--x64lang <tree>/build/x64lang --runtime-dir <tree>/wasm --clang $(command -v clang)
node tools/x64-docker-guest.mjs https://ghcr.io/v2/org/img/manifests/v1.0
node tools/x64-docker-guest.mjs --image-tar rootfs.tar --no-pull

# 本地镜像直连（local-first）：本机 daemon 已有的镜像/镜像 ID 按你写的原样用，
# 不查 registry、不 pull（只有 --pull 才刷新）
node tools/x64-docker-guest.mjs my-local-image:1.0 --exe /usr/bin/app --json
node tools/x64-docker-guest.mjs 9bf0751cbb6f --dry-run    # 只解析+导出，看摘要
```

静态镜像现在分两种可用形状：入口 ELF **未 strip**（有 `.symtab` 的 FUNC
符号），或**完全 stripped**（既无 `.symtab` 也无 `.dynsym`）。后者不再被工具
拒绝，而是把 ELF 原样交给带 `tools/x64lang/patches/stripped-entry.patch` 的
x64lang，由它从代码合成入口（规则与上限见 §3）；编译器早于该补丁时 lift 会
失败，`ELIFT` 的提示会点名这个补丁。官方 `busybox:1.36.1-uclibc` 里的 MOVNTI
另需 `tools/x64lang/patches/lift-opcode-gaps.patch`：它补上 MOVNTI 解码，并把
未建模的 x87 浮点函数按“x87 FP (unmodelled)”记录原因后跳过（§3/§8）。动态
镜像（带 `PT_INTERP`）不再被拒绝：计划在 rootfs 内解析，每个模块单独 lift，
见 §2.1 与 §3.0。真正还没证明的是**启动**（运行时在 musl 里撞到
`__stack_chk_guard` 的 GOT 槽 / 缺 TCB），见 §8。

主要选项（完整列表见 `--help`）：

| 选项 | 含义 |
| --- | --- |
| `--exe <guest path>` | 指定要 lift 的 ELF；默认按镜像 `Entrypoint`/`Cmd` 的 argv[0]，再试 `/bin/busybox`、`/bin/sh`、`/usr/bin/env` 等 |
| `--out <file>` | wasm 输出，默认 `./guest.wasm` |
| `--gzip` | 额外写 `<out>.gz`（`gzip -9 -n`，确定性） |
| `--firmware <file>` | 把镜像 rootfs 打成页面可上传的 `.c6img.gz`；动态入口写 `/2` 容器（多一张 `modules[]` 表，见 §4.1） |
| `--x64lang <bin>` / `--runtime-dir <dir>` | 编译器与 `x64_runtime.c`/`x64_mmu.c` 所在目录（默认 `$X64LANG_BIN`、PATH、`/tmp/x64lang-final/x64lang/build/x64lang`；runtime 默认取该树的 `wasm/`） |
| `--opt <O0\|O1\|O2\|Oz>` | 链接优化级，默认 `Oz`（与页面客户机配方一致） |
| `--split N\|auto` / `--jobs N` | 透传 `build-guest-fast.sh`，大 IR 并行分割编译 |
| `--fork` / `--asyncify` | shell profile（默认已含 `X64_ENABLE_FORK=1`）；`--asyncify` 追加 `wasm-opt --asyncify` |
| `--no-pull` | 只用本地镜像，绝不联网；本地没有就失败（提示 `--pull`、`docker load` 或 `--rootfs`/`--image-tar`） |
| `--pull` | 本地已存在也先 `docker pull` 刷新（即旧的“总是先 pull”行为）；与 `--no-pull` 互斥，同时给是用法错误（退出 2） |
| `--dry-run` | 只解析镜像、导出 rootfs、打印模块计划与**每个模块的完整 x64lang/clang argv**，不做 lift/link（不需要 x64lang；配合 `--json` 可看 `source`/`imageRef`/`imageId`、`plan` 与 `argv`） |
| `--keep` | 保留临时 rootfs / 工作目录（默认全部删除） |
| `--json` | stdout 只输出一个 JSON 摘要（进度日志走 stderr） |
| `--allow-dynamic` | 已无作用（动态入口现在是默认路径）；保留只为旧命令仍能跑，会记一条 warning |
| `--lib <guest path>` | 额外 lift 一个没有 `DT_NEEDED` 到达的模块（可重复；作为 `roles: ['lib']` 追加在计划末尾） |
| `--lib-path <dir>` | 解析器**优先**搜索的库目录（可重复，镜像内绝对路径），排在 `/lib`、`/usr/lib`、`/lib64`、`/usr/lib64` 之前 |
| `--clang <bin>` | 链接每个模块用的 clang（默认 `$CLANG`、PATH）；只有动态入口需要 |
| `--max-bytes` | 限制导出的 rootfs/tar 大小，超限直接拒绝 |

### 本地镜像直连（local-first）

普通镜像引用（不是 URL、不是 `--rootfs`/`--image-tar`）会**先**用
`docker image inspect --format '{{.Id}}' <你写的原样字符串>` 问本机 daemon：
命中就直接拿这个原样字符串做 `docker create`/`docker export`，日志里是
`image   my-local-image:1.0 (local 9bf0751cbb6f)`，**不会**调用 `docker pull`，
也没有 registry 往返。因此裸镜像 ID（12–64 位小写十六进制）、
`sha256:<64 hex>` 以及任何只在本地存在的名字都直接可用：`parseLocalImageSpec()`
只拒绝空串、空白/控制字符和 `?`/`#`，其余交给 docker 判断。

本地没命中（或给了 `--pull`）才回到 registry 路径：`normalizeImageRef()`
规范化 + `docker pull --platform linux/amd64`。若这个字符串根本不是合法的
registry 引用，会得到干净的用法错误（`EUSAGE`，退出 2），而不是一段 registry
解析报错。`--no-pull` 表示绝不 pull，本地没有就失败并给出 `--pull` /
`docker load` / `--rootfs` 的提示。

临时目录默认 `/tmp/c6os-x64-docker-guest`（lift 出来的 IR 约 100 MB，小机器
的 `/tmp` tmpfs 可能不够）：可用 `C6X_GUEST_WORK` 或 `TMPDIR` 指到更大的
文件系统；工具在 lift 前测一次剩余空间，不够会直接报 `ENOSPC` 而不是让
x64lang 写半截 IR。

退出码：`0` 成功；`1` 构建/校验失败；`2` 用法错误。失败时**不会**留下任何
`<out>`/`<out>.gz`/`<firmware>` 半成品（先在临时目录构建，最后“写下临时名 +
rename”安装；中途失败会回滚已装文件）。

## 2. 管线（命令级，便于手工复现）

工具内部实际执行的就是下面这些命令（`<work>` 是临时目录）：

```sh
# 0) 本地优先探测（普通引用；URL 直接走 registry）：命中就用原样字符串，不 pull
docker image inspect --format '{{.Id}}' <as-typed>

# 1) 只在本地未命中、或给了 --pull 时拉取；--no-pull 跳过这一步（本地命中也不拉）
docker pull --platform linux/amd64 <ref>
# 解析 + 导出（复用 tools/x64-docker-image.mjs 的 exportDockerRootfs）
docker create --platform linux/amd64 <ref> true       # -> <cid>
docker export -o <work>/rootfs.tar <cid>
tar -C <work>/rootfs -xf <work>/rootfs.tar --no-same-owner --numeric-owner
docker rm -f <cid>

# 2) 选 ELF：镜像 Config 的 Entrypoint/Cmd argv[0]，否则候选列表；
#    rootfs 内解析符号链接（绝不跟随宿主路径）
readelf -h/-l/-SW/-sW <rootfs>/<exe>                 # 校验 ELF64 / x86-64 / PT_INTERP / 符号
#    完全没有 .symtab 且没有 .dynsym 的静态 ELF 判定为可 lift（合成入口，§3），
#    不报 ESTRIPPED；符号表存在但没有 FUNC 条目时才拒绝

# 3) 修入口符号（st_size 为 0 的 _start 用下一个函数符号补长度）
#    完全 stripped 的 ELF 跳过这一步：没有符号可补，直接把 ELF 复制到稳定路径
python3 tools/x64lang/fix-start-sym.py <exe> <fixed>
cp <exe> <fixed>                                     # 仅完全 stripped 的 ELF

# 4a) 默认：direct 直出（--soft-mmu 两个后端都收；direct 用它自带的窗口表）
<tree>/build/x64lang <fixed> --backend=direct --soft-mmu --lift-all \
	--argv <argv0,argv1,...> -o <work>/guest.wasm --stats
#     direct 模块是自包含的：进程 argv 在构建期烘进初始栈（--argv 逗号分隔、
#     上限 64 项），envp 固定为 x64lang 的测试环境 ["FOO=bar"]；产物只导入
#     linux.syscall 与两个诊断桩，导出 memory/_start/__w_win_table。

# 4b) 旧管线：lift（--backend=ir）
<tree>/build/x64lang <fixed> --backend=ir --lift-all --soft-mmu -o <work>/guest.ll --stats

# 5) 链接（仅 IR；对象缓存 + wasm-ld + post-opt；shell profile）
sh tools/x64lang/build-guest-fast.sh --ir <work>/guest.ll --out <work>/guest.wasm \
	--runtime-dir <tree>/wasm --opt Oz --wait
# 需要 fork 语义的 shell 客户机再加上 --asyncify（页面当前客户机就是这么做的）
# build-guest-fast.sh 默认在 wasm-ld 之后跑 post-link `wasm-opt -Oz`（复现单发
# clang 的行为；`--no-post-opt` 可关，但本工具用默认值，产物更小且确定性更好）

# 6) 固件：manifest+blob → C6XIMG1 容器 → gzip（web/x64-alpine/web/image-firmware.mjs）
#    静态入口：manifest.format = c6os-x64-alpine-image/1；同一 inode 的硬链接在
#    blob 里只存一次（第一个路径是 owner，后续条目是 hardlink 行，见 §6）
#    动态入口：manifest.format = c6os-x64-alpine-image/2，多一张 modules[] 表和
#    模块 blob（见 §2.1 / §4.1）

# 7) 安装：cp 到 <dest>.part-<pid> 再 rename
```

`fix-start-sym.py` 只用下一步函数符号补 `_start` 的长度（原脚本原地改写；
本仓库版本改为可给出输出路径，便于“临时名 + rename”原子安装）。完全 stripped
的 ELF 没有符号表，脚本会以 exit 3 退出，因此工具**根本不调用它**：直接把选定
的 ELF 复制到同一个稳定路径（临时名 + rename）。万一脚本仍以 exit 3 退出（防
御路径），工具也回退到这次复制，而不是提前失败。

`build-guest-fast.sh` 的 lift 输入路径会被 x64lang **写进 IR**：同一路径才
有同一 IR、才能命中内容寻址对象缓存。工具因此把修好的 ELF 放在稳定路径
`/tmp/c6os-x64-docker-guest/elf/<fixer-sha>/<exe-sha16>/guest.fixed.elf`，
同一镜像第二次构建直接命中缓存（IR → 对象那次约 220 s 的 `-Oz` 编译跳过）。
stripped 的 ELF 也放在这个路径，只是内容是原 ELF 的副本。

### 2.1 动态镜像的模块管线（默认路径）

动态入口走的是模块契约，和 `tools/x64lang-install.mjs` 完全一致（一个导入的
1 GiB Memory + 一个导入的 funcref Table（槽数 = 4096 ×（64 个模块 + 1 个进程窗口）），
每个模块一个 4096 槽窗口，第一个窗口从 4096 开始；0..4095 是进程主窗口）：

```sh
# 2.1a) 计划：在已导出的 rootfs 内解析 PT_INTERP + DT_NEEDED（纯库，无子进程）
#       tools/x64-docker-dynamic.mjs 的 resolveDynamicModules(fsLike, '<entry>')
#       模块身份是 realpath：alpine 的 /lib/ld-musl-x86_64.so.1 -> libc.musl-x86_64.so.1
#       是**一个**模块，roles ['interp','needed']。上限：64 个模块 / 每模块 256 MiB /
#       闭包模块字节合计 2 GiB（resolver）或 1 GiB（本工具的共享 Memory）/
#       无 glibc loader。describePlan() 的表先打印出来。
#       计划被拒（缺 NEEDED / 超限 / glibc）→ 打印该表、退出 1、**不启动任何编译器**
#       （refused-not-partial：绝不 lift 半个闭包）

# 2.1b) 每个模块 lift（--backend=ir；module/rtld/table-base 只存在于 IR 行）
<tree>/build/x64lang <fixed.elf> --backend=ir -o <work>/module-0.ll \
	--program-module --table-base 4096
<tree>/build/x64lang <fixed.so>  --backend=ir -o <work>/module-1.ll \
	--module --rtld --table-base 8192

# 2.1c) 每个模块 link（clang/wasm-ld + 运行时加载器）
clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
	-Wl,--no-entry -Wl,--import-memory -Wl,--import-table \
	-Wl,--initial-memory=67108864 -Wl,--max-memory=67108864 \
	-Wl,--global-base=1048576 -Wl,--table-base=<n> -Wl,--allow-undefined \
	-Wl,--export-if-defined=_start ... -Wl,--export-if-defined=__x64_rtld_import \
	-DX64_RTLD=1 -DX64_LINUX_ABI=1 \
	<work>/module-N.ll <tree>/wasm/x64_runtime.c <tree>/wasm/x64_rtld.c \
	-o <work>/module-N.c6wasm

# 2.1d) 固件：/2 容器，modules[] 行 + 模块 blob
#   行字段：path（绝对，__x64_host_load_module 解析的路径）、kind（入口 image，
#   DSO dso）、soname、needed、module、sha256（.c6wasm）、elfSha256、
#   tableBase、offset、bytes。入口行的 path 是 guest 路径；DSO 行是
#   /lib/c6os/<soname>.c6wasm。
```

`--dry-run` 会打印 2.1a 的整张表和 2.1b/2.1c 每条命令的 argv，但不执行；
`--json` 的 `plan` 字段带同一份数据（`modules[]` 的 role/path/size/tableBase/
firmwarePath），`argv[]` 带每个模块的完整 argv。

模块 lift/link 失败会点名**是哪个模块**（序号、guest 路径、SONAME、roles、
tableBase），不是笼统地报入口 ELF；已完成的模块不会留下半成品固件。

## 3. 动态镜像（默认）与静态/stripped 合成（最重要）

x64lang 把 ELF 提成 wasm；**单个**产物的导入只有 `linux.syscall` 和
`env.__x64_host_*`（direct 产物换成 `linux.syscall` +
`env.__x64_bad_addr`/`env.__x64_trap` 两个诊断桩）。动态入口因此不是一个
自包含产物，而是**一组建在运行时加载器上的模块**（§2.1）：加载器
（`wasm/x64_rtld.c`）负责跨模块的导入/导出表和重定位，`libc` 等 DSO 是独立
模块。所以：

- 带 `PT_INTERP` / `DT_NEEDED` 的入口（动态 glibc/musl PIE）**是默认路径**：
  工具解析 rootfs 内的 interpreter + 闭包，每个模块单独 lift/link，并把
  DSO 写进 `/2` 固件的 `/lib/c6os/<soname>.c6wasm`。`--allow-dynamic` 已无
  作用（保留只为旧命令）。**未证明的是启动**：运行时的动态路径目前停在
  musl 的 `__stack_chk_guard` GOT 槽（`libc+0xa1f88`）和缺失的 TCB（`%fs:0`），
  这是运行时要修的部分，不是本管线（§8）。
- **glibc 的 loader/libc 仍被拒绝**（`E_DYN_GLIBC`）：运行时只有 musl 的
  加载器模型，glibc 的 `ld.so` 语义没有实现。计划会点名被拒的
  interpreter/libc 与原因，不会硬套一个 musl 模块。
- **完全 stripped 的静态 ELF（既无 `.symtab` 也无 `.dynsym`）可以 lift**：
  工具接受它，把 ELF 原样交给编译器。x64lang 侧需要两个补丁：
  `tools/x64lang/patches/stripped-entry.patch`（从代码合成入口，见下）与
  `tools/x64lang/patches/lift-opcode-gaps.patch`（解码官方镜像用到的
  MOVNTI `0F C3`，并把未建模的 x87 浮点代码按“x87 FP (unmodelled)”记录
  原因后跳过）。`busybox:1.36.1-uclibc`（静态 ET_EXEC、无符号表）就是这种
  形状；stripped 路径已用一个 `objcopy --strip-all` 的静态 BusyBox 端到端
  验证（§5）。该镜像的 x87 浮点 printf/dtoa 函数不会被 lift：非浮点 applet
  （`sh`/`ls`/`echo`/`cat`…）照常工作，一旦某个 applet 需要这些函数，运行期
  以 reason-4/reason-8 trap 结束（§8）。
- 符号表存在但没有任何 `FUNC` 条目（例如只剩一个空 `.dynsym` 的 static-PIE）
  仍按 `ESTRIPPED` 拒绝：这种形状既有符号表要校验、又找不到函数边界，工具
  不做猜测。

### stripped 合成规则（x64lang 侧）

补丁只在模块**完全没有 `.symtab`** 时启用（`Elf.has_symtab == 0`），所以未
strip 的镜像每条既有路径、每条既有诊断都逐字节不变。合成只补“入口类种子”，
不猜名字、不猜大小：

- 种子来源：`e_entry`、`DT_INIT`/`DT_FINI`、`.init_array`/`.fini_array` 槽位、
  IFUNC resolver、被物化成立即数的地址、数据表里的函数指针，以及无符号的
  直接调用目标（`call libc+0x4229a` 这类）。符号路径先跑
  （`lf_entry_at`/`lf_entry_inside`），有符号的目标永远走不到合成。
- 种子必须落在可执行段，且不能是 `.plt` stub（PLT 通过 GOT 槽位解析，永不
  lift）；落在镜像外/`.plt` 上是明确的 lift 错误，不会硬套一个大小。
- 大小不靠猜：`lf_synth_bounds` 用与“零长度符号”同一条 `lf_bound_linear`
  线性解码，遇到支配所有直接分支目标的第一条终止指令为止。上界取三者最小值：
  最近的下一个 `STT_FUNC` 符号、本可执行段末尾、以及
  `LF_SEED_CAP_BYTES = 8192` 字节 / `LF_SEED_CAP_INSNS = 2048` 条指令。
- 函数以诊断表已有的匿名名 `sub_<16hex>` 注册，直接调用与重定位按精确地址
  命中，trap 里也能看到它；之后走普通可达集机制（解码、预扫描、发射、分派），
  没有第二套解码器。
- 直接分支的冷块：条件分支可以跳到函数主 `ret` 之后的冷块，但只有
  `LF_SYNTH_NEAR_MAX = 4096` 字节内的目标才算“函数内边”；更远的跳转按尾转移
  处理，目标自成新入口。
- 诚实失败：合成体在 cap 内不终止、解不出指令、跑出所在段，或种子落在镜像外/
  `.plt` 上，都是**有界诊断**的 lift 错误（带地址和 cap，例如
  `synthesized seed sub_… at 0x…` + `decode cap`），不会静默产出错误代码。
  边界猜错时（例如冷块正好在 4 KiB 之外）运行期会以 reason-4/reason-8 trap
  结束，而不是错得无声。

补丁位于 `tools/x64lang/patches/stripped-entry.patch` 与
`tools/x64lang/patches/lift-opcode-gaps.patch`，应用与重建方式见
`tools/x64lang/README.md`。工具侧不探测编译器版本：早于 stripped-entry 的
x64lang 会在 lift 阶段失败，`ELIFT` 的提示会点名 stripped-entry 补丁（工具
不另加指令补丁的提示；MOVNTI 的失败信息来自编译器）。

现实中的官方镜像：

| 镜像 / 二进制 | 链接方式 | 符号 | 本管线 |
| --- | --- | --- | --- |
| `busybox:1.36`（Docker Hub 当前 tag） | 动态 glibc PIE（`/lib64/ld-linux-x86-64.so.2`） | 有 `.dynsym` | ❌ glibc：计划在解析阶段就以 `E_DYN_GLIBC` 拒绝（运行时没有 glibc loader） |
| `busybox:1.36.1-musl` | static-PIE（无 `PT_INTERP`） | 只剩 1 个空 `.dynsym` | ❌ 有符号表但无 FUNC（`ESTRIPPED`） |
| `busybox:1.36.1-uclibc` | 静态 ET_EXEC | 无符号表（完全 stripped） | ✅ `stripped-entry.patch` + `lift-opcode-gaps.patch`：MOVNTI 已解码；x87 浮点 printf/dtoa 函数按“x87 FP (unmodelled)”跳过，被调用才 trap，非浮点 applet 正常 |
| `alpine:3.22 /bin/busybox` | 动态 musl（`/lib/ld-musl-x86_64.so.1`，与 `libc.musl-x86_64.so.1` 同一文件） | 无 `.symtab` | ✅ 计划 2 个模块（libc 兼 interp+needed），lift `modules=2 relocs=1540 dispatcher=19765 skipped=0`；固件 `/2` 带 `/lib/c6os/libc.musl-x86_64.so.1.c6wasm`。**启动仍待运行时修复**（§8） |
| 项目自建的 BusyBox 1.38.0（zig cc，静态、带调试符号） | 静态 ET_EXEC | `.symtab` 1337 个 FUNC | ✅ 全流程通过 |

所以“任意镜像直接出 c6os wasm”今天对三类镜像成立：

1. 入口是**静态且未 strip** 的 ELF；
2. 入口是**静态且完全 stripped** 的 ELF（需要带
   `stripped-entry.patch` 的 x64lang，官方 busybox 这种用到 MOVNTI/x87 的形状
   还要 `lift-opcode-gaps.patch`；`busybox:1.36.1-uclibc` 即此类，实测见 §5）；
3. 入口是**动态 musl** 的 ELF：计划 + 每个模块的 lift/link + `/2` 固件都已
   产出并测试（§6 的 `x64-docker-guest-dynamic.test.mjs`），但**启动**还依赖
   运行时把动态路径跑通（§8）；glibc 镜像仍在解析阶段被拒。

多 DSO 的静态绑定路线（`--lib`/`--lib-path` + `PT_INTERP`/`DT_NEEDED` 解析 +
`DT_RELR`）见 `docs/x64lang-dynamic-linking.md`；工具侧已实现的是模块化路线，
`--lib`/`--lib-path` 现在分别是“额外模块”和“优先搜索目录”。

## 3.1 direct 产物的地址空间（窗口表）

direct 后端不做 1:1 映射，也没有 `x64_runtime.c`：它在产物里写一张窗口表
（导出全局 `__w_win_table`，i64）。表头是 `u32 count, u32 spare`，接着每行
24 字节 `{i64 base, i64 size, i32 host, i32 kind}`；`kind` 0=后端 scratch、
1=镜像、2=普通 RAM、3=mmap、4=brk。`busybox:1.36.1-uclibc` 的 7 行实测：

```
k0 base=0x100              size=0xf00      host=0x0        | k1 base=0x400000 size=0x11e000 host=0x10000
k4 base=0x4000000          size=0x400000   host=0x12e000   | k2 base=0x6000000 size=0x10000 host=0x52e000
k2 base=0x20000000         size=0x100000   host=0x53e000   | k3 base=0x80000000 size=0x1000000 host=0x63e000
k2 base=0x7fffff010000     size=0x801000   host=0x163e000
```

宿主要么按行翻译、要么明确报错，**不能假设 guest VA == 线性偏移**：

- 发射器已把 `WM_SYS_PTR` 里的 syscall（0/1/2/4/5/6/16/21/63/79/82/83/84/87/
  89/90/92/96/160/228/257/258/262/318）的缓冲参数**预先翻成线性偏移**，宿主
  必须原样使用；其余 syscall 的地址是 guest VA，必须过窗口表（`tools/x64lang-parity.mjs`
  的 `translateGuestAddr`、`web/x64-alpine/web/adapter.mjs` 的 `_directOffset`）。
- `brk(12)`/`mmap(9)` 由宿主从 kind-4/kind-3 行里 bump 分配（direct 产物在
  客户机内没有堆管理器）；`mprotect/munmap` 是 no-op；没有对应行时返回
  `-ENOSYS`，不猜。
- 越界读/写走 `env.__x64_bad_addr`，结构性 trap 走 `env.__x64_trap`；两者都
  以 `x64lang: bad guest address …` / `guest trap at …` 进入宿主的 trap 台账
  （退出码 134/132），与 IR 路径同一套诊断口径。

## 4. 产物与页面

- `guest.wasm`（+ `.gz`）：c6os wasm 客户机。IR 产物的导入是
  `linux.syscall` + 若干 `env.__x64_host_*`、导出 `x64_mmu_*`；direct 产物导入
  `linux.syscall` + `env.__x64_bad_addr`/`env.__x64_trap`，导出
  `memory`/`_start`/`__w_win_table`（窗口表见 §3.1）。
- `<firmware>.c6img.gz`：与 `tools/x64-docker-image.mjs` 完全相同的容器
  （`C6XIMG1\n` + u32 LE manifest 长度 + manifest JSON + blob，再 gzip）。
  页面 `web/x64-alpine/index.html` 的 **upload image** 按钮接受
  `.c6img/.c6img.gz/.gz`，`web/worker.js` 用
  `parseFirmwareContainer()` 解析成 `manifest`+`blob` 并交给 `ImageFs`，
  于是同一个 wasm 客户机从上传的 rootfs 启动（`meta.image.source='upload'`）。

### 4.1 动态入口的产物

动态入口产出**一组建在运行时加载器上的模块**，而不是一个自包含 wasm：

- `--out`（+ `.gz`）：**主程序模块**，即页面加载的入口。它和 DSO 一样导入
  Memory/Table，额外带 `_start`/`__x64_call` 等运行时导出；`--backend=ir`
  的模块行由 `x64_rtld.c` 的加载器提供跨模块解析。
- `--firmware`：`c6os-x64-alpine-image/2` 容器。`/1` 的 rootfs manifest + blob
  一字不改，另加：

  | 字段 | 含义 |
  | --- | --- |
  | `manifest.modules[]` | 每个模块一行：`path`（绝对路径，`__x64_host_load_module` 的解析键）、`kind`（`image`=入口，`dso`=共享库）、`soname`、`needed`、`module`、`sha256`（`.c6wasm` 内容）、`elfSha256`（源 ELF）、`tableBase`、`offset`、`bytes` |
  | `manifest.modulesBytes` | 模块 blob 的字节数 |
  | 模块 blob | 各 `.c6wasm` 按行顺序拼接，`offset`/`bytes` 切分 |

  DSO 行的 `path` 是 `/lib/c6os/<soname>.c6wasm`（`docs/x64lang-runtime-loader.md`
  §3 P4），入口行的 `path` 是它的 guest 路径。adapter 侧
  `createModuleStore({manifest, modules, modulesBlob})` 直接吃这张表，
  `resolveInstalledModule()` 按 SONAME → 精确路径 → basename 的顺序解析
  （`web/x64-alpine/web/adapter.mjs`，本工具不改它）；`_hostLoadModule` 的
  `dlopen` 要求 `kind === 'dso'`，正是这里的 DSO 行。

注意上传与客户机是**两件事**：上传的 `.c6img.gz` 只换**文件系统**，执行
代码仍是页面加载的那个 guest wasm（`adapter.mjs` 对每个进程只实例化同一个
`guestWasm`，execve 只换 argv/文件系统视图）。要用镜像自己的二进制运行，
必须同时把它的 wasm guest 换进页面 —— 页面的 guest wasm 覆盖（guest
override）尚未接入上传 UI，是后续项。本工具产出的 wasm + `.c6img.gz` 这一
对是配对使用的。

## 5. 实测（本机 2026-12-05，项目 BusyBox 1.38.0，静态 3,339,576 B）

| 阶段 | 冷启动 | 说明 |
| --- | --- | --- |
| 解析/选 ELF | 0.03 s | `readelf -h/-l/-S/-s` 校验 + 符号计数 |
| lift | 7.0–8.0 s | IR ≈98.3 MB，`functions=1184 instructions=79428` |
| 链接（`-Oz`，IR→对象，冷） | 220–246 s | 对象 40.5 MB；`wasm-ld` 0.1 s |
| 链接（同镜像第二次） | 26–28 s | 稳定 ELF 路径 → IR 命中 → 对象缓存命中，只剩 `wasm-ld` + post-opt |
| post-link `wasm-opt -Oz` | 25–27 s | 默认开启（去掉 name 段，代码约 −7%）；冷链接时间之外再加这一段 |
| 产物 | 9,956,266 B wasm | `sha256 9d4037733e6a1a3a…`；`gzip -9` 1,637,833 B |
| 固件打包（3.2 MB rootfs） | 0.1 s | 54–66 entries，blob ≈3.34 MB，`.c6img.gz` ≈1.1 MB |

（IR 里嵌着 lift 输入的路径字符串，所以 IR 字节数/sha 会随临时路径长度变化；
`build-guest-fast.sh` 的缓存按 IR 内容寻址，工具用稳定路径保证可命中。上面
的 wasm 大小/sha 取自 2026-12-05 的 `build-guest-fast.sh` 默认 post-opt。）

同一个 wasm 在 x4d adapter + `c6os.wasm` 内核里实测：`busybox echo hello`
输出 `hello`（rc=0，`mmu=soft`，无 trap）；`busybox --list` 输出 48 个 applet，
含 `sh`/`echo`/`top`。

### 完全 stripped 的实测（2026-12-06）

把同一个项目 BusyBox 用 `objcopy --strip-all` 去掉全部符号（335,688 B，
既无 `.symtab` 也无 `.dynsym`），走 `--rootfs` 全流程：

| 阶段 | 冷启动 | 说明 |
| --- | --- | --- |
| 解析/选 ELF | 0.02 s | `stripped: true`、`funcSymbols=0`、`static: true` |
| `fix-start-sym.py` | 跳过 | 无符号表可补：ELF 原样复制到稳定路径 |
| lift（合成入口） | 12.2 s | IR ≈189.8 MB，`functions=1220 instructions=154246` |
| 链接（`-Oz`，IR→对象，冷） | 500.1 s | 对象 51.0 MB；post-opt `wasm-opt` 29.3 s |
| 产物 | 18,682,765 B wasm | `sha256 401b1f93b1fb10bb…`；`gzip -9` 2,719,035 B |
| 固件（该 rootfs 用符号链接做 applet） | 0.03 s | 56 entries，blob 327.8 KB，`.c6img.gz` 204,324 B |

同一个 wasm 在 adapter 里实测：`busybox echo hello` → `hello`（rc=0、无 trap、
`mmu=soft`），`busybox --list` 48 个 applet 含 `sh`/`echo`/`top`——stripped 静态
ELF 从“校验 → 合成 lift → 链接 → 固件 → 启动”整条路径都已跑通。

官方 `busybox:1.36.1-uclibc` 也走同一条路径（`stripped: true`、跳过 fixer、
直接 lift），但需要 `stripped-entry.patch` + `lift-opcode-gaps.patch`：MOVNTI
已能解码，未建模的 x87 浮点 printf/dtoa 函数被记录原因并跳过；非浮点 applet
（`sh`/`ls`/`echo`/`cat`/`top`…）正常，浮点 applet 调用到这些函数时以
reason-4/reason-8 trap 结束。

### 默认路径（direct 直出）实测（2026-12-06）

本地镜像 `busybox:1.36.1-uclibc`（`7dbefae33a21`），命令只加输出路径，backend
用默认值：

```sh
node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc \
	--out guest.wasm --firmware guest.c6img.gz --json
```

| 项 | 实测 |
| --- | --- |
| 端到端 | **20.3 s**（`resolve 32 ms` / `export 158 ms` / `select 21 ms` / `inspect 90 ms` / `firmware 76 ms` / `install 19 ms`；`linkMs = 0`，没有 IR、没有 wasm-ld） |
| x64lang | `--backend=direct --soft-mmu --lift-all --argv sh`；`stats backend=direct funcs=3935 instructions=273986 unsupported_insns=0` |
| 产物 | `guest.wasm` 39,514,983 B（`--argv busybox,echo,hello` 时；默认 `sh` 时 39,514,951 B，`sha256 21dca53c…`），`.c6img.gz` 767,191 B（440 entries、blob 1,227,520 B） |
| 启动（`--argv busybox,echo,hello`） | adapter + `c6os.wasm`：`echo hello` → `hello\n`（rc 0，trap 台账为空，窗口表 7 行见 §3.1）；`busybox --list` → 404 行 / 2,777 B |
| 启动（默认 `--argv sh`） | 写本节时：trap `reason 2 (divide error)` @ `0x4035c2`（x64lang `tests/direct_host.mjs` 得到同一结果），当时记为 A2（`div` 形态）缺口。**A2 现已关闭**：`docs/parity.md` §9.2 在同一条 `--backend direct` 路径上 405/405 逐字节一致（`mismatched 0`）；本行没有重测，保留为历史值 |

对比同一镜像的 IR 路径（§5 表：lift 7–12 s + 链接 220–500 s + post-opt 25–29 s），
direct 把端到端从**分钟级**压到 **20 s**，产物是 IR 的 2–4 倍大（39.5 MB vs
9.9/18.7 MB）：尺寸换时间，页面按需 gzip 后 767 KB。

## 6. 验收测试

```sh
node tools/x64-docker-guest.test.mjs
```

测试按以下断言分组（本地镜像、不联网）：

1. 构建一个静态、未 strip 的 BusyBox 镜像（`docker import`，`CMD ["sh"]`），
   走完整镜像引用路径（`--no-pull`）：
   入口自动选择 `CMD -> /bin/sh -> /bin/busybox`、ELF 校验、wasm 字节/sha、
   `linux.syscall` 导入、`--gzip`、阶段计时、`--json` 摘要；
2. `--firmware` 产物用 `web/x64-alpine/web/image-firmware.mjs` 解析：
   `c6os-x64-alpine-image/1`、blob 长度一致、`/bin/busybox` 普通文件、
   `/bin/sh -> /bin/busybox` 符号链接、`source` 为镜像引用、`writable` 含 `/tmp`；
3. 该 wasm + 固件在 x4d adapter 里真跑：`busybox echo hello` 输出 `hello`，
   `busybox --list` 含 `sh`/`echo`/`top`；
4. 计划被拒的动态镜像（glibc 的 `alpine:3.22` 变体/缺 NEEDED 的合成镜像）
   **非 0 退出、不产出任何文件、不启动任何编译器**，错误码 `EDYNAMICPLAN`、
   信息含被打点的 NEEDED/SONAME（旧的“动态即拒绝”行为已移除）；
5. 静态但完全 stripped 的镜像（`busybox:1.36.1-uclibc`，本地存在时）**构建并
   启动**：构建退出 0、`summary.ok === true`、`exe.guestPath === '/bin/busybox'`、
   `exe.elf.stripped === true`，wasm 字节/sha 与 `linux.syscall` 导入一致、
   `--gzip` 写出；`--firmware` 解析后 `/bin/echo` 是 `kind: 'file'` 且带非空
   绝对 `hardlink`，hardlink 行指向“排序后第一次出现”的 payload owner，0 字节
   窗口、`size` 等于 owner 的大小；`ImageFs` 读 `/bin/busybox` 得到 > 1 MB，
   读 `/bin/echo` 与 `/bin/busybox` 字节完全相同，`/bin/sh` 也能解析；
   `manifest.blobBytes < 8 MiB`、`.c6img.gz` 容器 `< 16 MiB`；最后在 adapter 里
   跑 `busybox echo hello`（rc 0、无 trap、输出含 `hello`）与 `busybox --list`
   （含 `sh`/`echo`/`top`）。

`tools/x64-docker-guest-dynamic.test.mjs` 是动态路径的**离线**门（无 docker、
无真 x64lang、无 wasm-ld、不启动）：合成 ELF（Ehdr + PT_LOAD/PT_INTERP/
PT_DYNAMIC + `.dynamic`）+ 真实目录 rootfs + argv 记录用的 x64lang/clang stub，
断言：

1. 合成 musl 镜像的计划是 **2 个模块**，符号链接指向的 interpreter/libc 是
   同一个模块（`roles: ['interp','needed']`）；
2. `--dry-run` 打印整张计划 + 每个模块的 x64lang/clang 完整 argv，且两个 stub
   日志都为空（没启动任何东西）；
3. 真构建：入口 `--program-module --table-base 4096`、DSO
   `--module --rtld --table-base 8192`，各一次 lift + 一次 link，入口模块写成
   `--out`；
4. `--firmware` 产出 `/2`：入口行 `kind: image` 在 guest 路径，DSO 行
   `kind: dso` 在 `/lib/c6os/<soname>.c6wasm`，`tableBase`/`offset`/`bytes`/
   `sha256`/`elfSha256` 齐全，且**未修改的 adapter** 的
   `createModuleStore()`/`resolveInstalledModule()` 能按 SONAME、精确路径和
   basename 取回同一个 DSO；
5. 拒绝的三种计划（缺 NEEDED、>16 模块、glibc）：退出 1、`EDYNAMICPLAN`、
   JSON 里 `plan.ok === false`，且 x64lang 从未启动；
6. 静态入口行为不变（无计划、direct argv）；`--backend=direct` 配动态入口被
   拒绝（module 行只存在于 IR）；`--lib` 追加第三个模块并拿到自己的窗口；
   某个模块 lift 失败时点名该模块（不是入口），且不写固件。

固件硬链接去重契约（打包器侧）：按路径排序遍历，同一 inode 的**第一个**路径
是 payload owner（`kind: "file"`，带真实 `offset`/`bytes`）；后续条目保留
`kind: "file"`，增加 `hardlink: "<owner 的绝对路径>"`，并带
`offset: 0, bytes: 0, size: <owner 大小>`；blob 里字节只出现一次。官方
`busybox:1.36.1-uclibc` 排序后第一次出现的是 **`/bin/[`**（它排在
`/bin/busybox` 前面），所以 `/bin/busybox`、`/bin/echo`、`/bin/sh` 都是
`hardlink: "/bin/["` 的 0 字节行；406 个 `/bin` 条目里 405 个共享该 inode
（1 个 owner + 404 个 hardlink 行），另有独立的 `/bin/getconf`（81,536 B）也是
payload owner。去重前每个硬链接各存一遍约 **464 MB**（405 × 1,145,088 B），
去重后 blob 1,227,520 B，`.c6img.gz` 远小于 16 MiB。`ImageFs` 在构造时把
hardlink 行的 data 别名到 owner，因此 `stat`/`read` 看到的是 1,145,088 B。

可调环境变量：`X64LANG_BIN`（=`X64LANG`/`C6X_X64LANG`）、
`X64LANG_RUNTIME_DIR`（=`C6X_RUNTIME_DIR`）、`C6X_TEST_BUSYBOX_ELF`（静态未
strip 的 BusyBox ELF，默认探测 `/tmp/tools-parity-bb/busybox-full-lift.elf`、
`/tmp/argv-env/bb/busybox_unstripped`）、`C6X_TEST_IMAGE`（可直接给一个已
import 好的镜像）、`C6X_TEST_DYNAMIC_IMAGE`/`C6X_TEST_STRIPPED_IMAGE`、
`C6X_GUEST_WORK`/`TMPDIR`（工作目录）、`C6X_GUEST_TIMEOUT_MS`、
`C6X_BUILD_TIMEOUT_MS`。

本机 2026-12-05 未 strip 路径的两次实测：冷启动（首次编译 IR）**254.0 s**，
同镜像第二次 **35.4 s**（`lift 7.0 s`、`link 27.9 s`，其中 25–27 s 是 post-opt
`wasm-opt`）。加入 stripped 用例后断言分组变多，PASS 条数以实际输出为准；选哪个
BusyBox ELF 由 `C6X_TEST_BUSYBOX_ELF` 决定，产物字节只对同一 ELF 可复现，
想稳定命中缓存就把该变量钉死。

没有 x64lang、docker 或静态 ELF 时，相关段落打印 `SKIP` 并以 0 退出；有断言
失败时退出 1。首次运行会编译 98 MB IR（约 4 分钟，缓存到
`~/.cache/x64lang-wasm`），之后同一镜像秒级 relink。stripped 用例还需要
`stripped-entry.patch`（+ 该镜像的 `lift-opcode-gaps.patch`）的 x64lang。

## 7. 失败模式速查

| 现象 | 原因 / 处理 |
| --- | --- |
| `the dynamic module plan … was refused`（`EDYNAMICPLAN`） | 计划不完整：看紧随其后的 `REFUSED` 表和 `error:` 行。缺 NEEDED → 该 SONAME 不在 `/lib`/`/usr/lib`/`/lib64`/`/usr/lib64`（可用 `--lib-path` 指目录）；`E_DYN_TOO_MANY_MODULES` → 闭包超过 64 个模块；`E_DYN_MODULE_TOO_LARGE` → 某模块超过 256 MiB 的镜像跨度；`E_DYN_CLOSURE_TOO_LARGE` → 模块字节合计超过 2 GiB（共享一个 wasm32 线性内存）；`E_DYN_GLIBC` → glibc loader/libc，运行时没有 glibc loader。**计划被拒时不会启动任何编译器** |
| `module N (…, SONAME …) failed to lift` / `failed to link`（`ELIFTMODULE`/`ELINKMODULE`） | 定位到具体模块（序号、guest 路径、SONAME、roles、tableBase）。lift 失败通常是该 DSO 用到的指令/重定位还没建模；link 失败通常是 clang/wasm-ld 或 `--runtime-dir` 里缺 `x64_rtld.c` |
| `the symbol table has no FUNC entries` | 有符号表但没有任何函数（例如只剩空 `.dynsym` 的 static-PIE）：工具不做合成；换未 strip 的构建或换镜像 |
| `x64lang lift failed …` + 提示 `stripped-entry.patch` | 编译器早于 stripped 合成补丁：按 `tools/x64lang/README.md` 应用 `tools/x64lang/patches/stripped-entry.patch` 并重建 x64lang |
| `does not decode … unsupported two-byte opcode 0x0f c3` | 编译器早于 `lift-opcode-gaps.patch`（不认 MOVNTI）：按 `tools/x64lang/README.md` 应用 `tools/x64lang/patches/lift-opcode-gaps.patch` 并重建 |
| 浮点 applet（如 `awk`/`bc`）trap，reason 4/8 | 该函数是未建模的 x87 浮点代码，编译期按“x87 FP (unmodelled)”记录原因并跳过；非浮点 applet 不受影响，只有真调用到它才 trap（不会静默出错） |
| `synthesized seed sub_… at 0x…` / `decode cap` | 合成体在 `LF_SEED_CAP_BYTES`/`LF_SEED_CAP_INSNS` 内没有终止，或种子落在镜像外/`.plt` 上；这是有界诊断（带地址与 cap），不是静默错误 |
| `--backend=direct cannot emit the modules a dynamic image needs` | module 行（`--module/--rtld/--table-base`）在 x64lang 里只存在于 IR 后端：去掉 `--backend=direct` 或改 `--backend=ir`（静态入口仍可用 direct） |
| `clang not found`（`ECLANG`） | 动态入口要 link 每个模块：装 clang（带 wasm32 target/wasm-ld）或给 `--clang` / `$CLANG` |
| `cache lock busy` | 另一个大链接持有 `build-guest-fast.sh` 的锁；工具默认 `--wait` 排队 |
| `ENOSPC`（`work dir: only … free`） | `/tmp` 太小；设 `C6X_GUEST_WORK`/`TMPDIR` 到更大的盘，或清理临时文件 |
| `image … is not available locally (--no-pull)` | 本地 daemon 没有该镜像，且 `--no-pull` 禁止拉取：去掉 `--no-pull`（或加 `--pull`）联网拉；离线就先 `docker load < img.tar` 再重跑（本地命中不会联网）；也可 `--rootfs`/`--image-tar` |
| `image … is not available locally and is not a valid registry reference` | 名字不在本地、也不像合法 registry 引用（拼错或自定义本地名）：`docker images` 核对名字/换镜像 ID；离线用 `docker load`；或 `--rootfs`/`--image-tar` |
| `--pull and --no-pull are mutually exclusive` | 两个参数语义相反，只留一个（`--pull` 强制刷新，`--no-pull` 绝不联网） |
| `registry unreachable` | docker daemon 的代理/镜像源问题（拉取发生在 daemon 里，不在本工具） |

## 8. 已知缺口

- **动态镜像的启动**（本阶段唯一未证明的事）：计划、每模块的 lift/link 与
  `/2` 固件都已实现并在 §6 的门里断言，但运行时把动态镜像跑起来还差一步：
  加载器进入 musl 后停在 `__stack_chk_guard` 的 GOT 槽
  （`libc+0xa1f88`）和一个缺失的 TCB（`%fs:0`）。这属于运行时
  （`wasm/x64_rtld.c`/`x64_runtime.c`）的修复，另一个 worker 在做；本管线
  不因此回退（不会把动态入口重新当成错误），也不声称“已能启动”。
  glibc 仍被明确拒绝（`E_DYN_GLIBC`），不在本阶段的范围内。
- stripped 合成的边界是启发式的：直接分支的冷块只在 `LF_SYNTH_NEAR_MAX`
  （4 KiB）内算函数内边，更远的冷块会自成入口；一旦在冷块中段进入，运行期会
  以 reason-4/reason-8 trap 结束。合成体本身如果无法在
  `LF_SEED_CAP_BYTES`/`LF_SEED_CAP_INSNS` 内定界，是明确的 lift 错误并报出
  地址与 cap（见 §3），不会静默产出错误代码。
- 未建模的 x87 浮点：`lift-opcode-gaps.patch` 只补 MOVNTI 解码；x87 浮点算术
  整体不在 lift 模型里，相关函数（官方 busybox 的 printf/dtoa 路径）在编译期
  被记录为“x87 FP (unmodelled)”并跳过，被调用时以 reason-4/reason-8 trap
  结束；非浮点 applet 不受影响。
- 页面 guest override：上传 `.c6img.gz` 只替换文件系统，不能替换客户机
  wasm；页面尚未提供 guest 上传/选择。
- direct 产物的 `argv` 是**构建期**烘死的（`x64lang --argv a,b,c`，逗号分隔、
  上限 64 项），`envp` 固定为 x64lang 的测试环境 `["FOO=bar"]`（x64lang 侧尚无
  `--env`）：要跑哪个 applet 就在构建时给哪个 argv，运行时换 argv 不会生效。
  另外 `busybox sh` 当时会走到 A2 的 `div` 缺口（`reason 2 (divide error)`）；
  A2 已按 `docs/parity.md` §9.2 关闭，本条没有重测。
- 固件打包在内存里拼 blob（与 `tools/x64-docker-image.mjs` 相同限制），
  超大镜像请配合 `--max-bytes`。