# x64lang 动态模块：编译期独立编译，运行期动态加载（设计）

目标（用户 2026-12-06 指令）：**编译时把每个动态库单独编译成模块；运行时由 guest
里的动态加载器按需加载、重定位、解析符号并调用**。这是
`docs/x64lang-dynamic-linking.md` 的下一步——那份是这条线的**实测状态**文档
（本树里 `tools/x64-docker-guest.mjs` 与 `web/x64-alpine/tests/*` 引用的是它）——
并保留其中已完成的 M2 链路（`--lib`、GOT/PLT、COPY、IRELATIVE/IFUNC、init/fini、
DT_RELR）。

> 2026-12-07 校：施工顺序受后端选择约束。默认后端是 `direct`，而模块发射
> （`--module`/`--rtld`/`--table-base`、`--program-module`）只有 IR 路径有，
> 直出后端遇到即报错退出（`docs/x64lang-backend-default.md` §1「模块发射」行；
> `docs/x64lang-gap-register.md` B6/A8）。所以在 direct 补齐模块行之前，本文的
> 加载器只能 `--backend=ir` 走。

## 1. 硬约束：wasm32 不能在运行时生成代码

c6os guest 是一个已经编译好的 wasm 模块。WebAssembly 没有 JIT，所以“运行时动态
加载模块”只有两种可实现语义：

- **A. 代码预置、加载延迟**：所有可能用到的 DSO 在构建时就 lift 进同一个 wasm，
  每个模块有独立 guest 窗口；运行时加载器负责**何时**把模块映射进地址空间、
  应用重定位、解析符号、跑 init/fini（即 `dlopen` 的语义），但代码字节在构建期
  已确定。`dlopen` 一个未预置的库 = 明确错误（`ENOENT`/`EMODNOTFOUND`）。
- **B. 多 wasm 模块 + 宿主实例化**：每个 DSO 编成独立 wasm 模块，共享
  `WebAssembly.Memory` 与一个导入的 `WebAssembly.Table`；adapter 在运行时
  `WebAssembly.instantiate` 新模块（代码从固件/OPFS 解出），导出函数写入共享表，
  主模块用 `call_indirect` 跨模块调用。这才是“运行时真正加入新代码”，代价是
  lift 输出、adapter、ABI 都要分模块化。

**决定（2026-12-06，用户明确“运行是动态加载”）**：主路线是 **B**，不是 A。
即每个 DSO 在编译期被 x64lang 单独 lift 成自己的 wasm 模块（独立的 `.c6wasm`
条目），主程序产物里**不含** DSO 代码；运行时由 adapter/运行时加载器在
`dlopen()` 时从固件（或 OPFS/HTTP）取出该模块字节、`WebAssembly.instantiate`
实例化、接入共享内存与共享函数表、应用重定位、解析符号、跑 init，再返回
handle。A 只作为“模块已随主 wasm 打包”时的回退优化，不满足“运行是动态加载”。

必须诚实说明的边界：wasm32 没有运行时编译能力，所以“动态加载”的对象只能是
**构建期已经 lift 过的 wasm 模块**——不能把镜像里任意 x86-64 ELF 在运行时变成
可执行代码（那需要在 guest 里再跑一个 x64lang 编译器/JIT）。构建期未知的 DSO
只要它的 `.c6wasm` 在固件里（例如镜像自带的 `/lib` 全部预 lift 后打包），运行时
`dlopen` 仍成立；固件里没有的 `.so` 才只能报 `ENOENT`。

## 2. 现状盘点（已具备 / 缺失）

已具备（x64lang M2，`src/x64/link/*.c6`）：

- 多 DSO 程序模型：模块 0 主程序 + 最多 15 个 DSO，窗口 `0x10000000 + id*0x01000000`，
  每模块 ≤16 MiB；
- 跨模块符号解析（全局作用域、strong/weak、visibility）、GOT/PLT、`GLOB_DAT`/
  `JUMP_SLOT`/`COPY`/`IRELATIVE`/IFUNC、init/fini 顺序；
- `DT_RELR`/`DT_RELA` 解析（`dt-relr.patch` 之后），`@x64_apply_relocs` 扁平
  Reloc 数组；
- 运行时 `x64_mod_names` / `x64_init_module`（模块名与初始化钩子已存在）；
- `dlopen` 的“预 lift 模块”路径（`link/model.c6` 里已有按名字找模块的雏形）。

缺失（也就是本设计要做的）：

1. **lift 期不再静态绑定**：现在跨模块调用在 IR 里被直接解析成 `@sub_<addr>`；
   运行期加载需要保留“符号 → 模块/偏移”的间接层（GOT 槽在运行时填），并让
   `--lazy` 模块不进入静态链接结果。
2. **运行时加载器**：在 `wasm/x64_runtime.c`（或新 `x64_rtld.c`）实现
   `x64_rtld_init/load/unload/resolve/relocate/init_module`，把现有 lift 期
   `link.c6` 的算法搬到 C，输入是 IR 数据段里的 reloc 表 + dynsym/dynstr/hash。
3. **符号表随产物携带**：`--emit-rtld` 时把 `.dynsym`/`.dynstr`/`.gnu.hash`
   （或压缩后的自定义表）、`PT_TLS`、init/fini 数组、`DT_NEEDED` 以只读数据段
   形式写进 wasm；`--stats` 报告字节数。
4. **`dlopen`/`dlsym`/`dlclose` 语义**：guest 调用 `dlopen("libfoo.so")` →
   运行时按 `DT_NEEDED`/SONAME 查模块表 → `x64_rtld_load` → 返回 handle；
   `dlsym` 查符号；`dlclose` 只做引用计数与 fini（代码不卸载，窗口保留）。
5. **TLS**：每模块 `PT_TLS` 镜像、`fs` base、`TPOFF64/GOTTPOFF/DTPMOD64/DTPOFF64`；
   当前 `AT_BASE=0`、TLS 只有主程序。
6. **启动 prelude**：动态主程序的 `_start` 期待 loader 已完成重定位/auxv/TLS；
   A 路线下由运行时在进入 `_start` 前完成 `x64_rtld_init(main)`，并合成
   `AT_BASE`/`AT_PHDR` 等 auxv 项。
7. **工具链**：`tools/x64-docker-guest.mjs` 读 `PT_INTERP`，在 rootfs 内递归解析
   `DT_NEEDED`（≤16 模块、≤16 MiB/模块），自动生成 `--lib` 列表；缺库/超限给
   明确错误；固件保留 `.so` 文件供运行时按路径 `dlopen`。

## 3. 分阶段与验收（B 主路线）

- **P1 单 DSO 独立编译**：`x64lang --shared libfoo.so -o libfoo.c6wasm`（新
  `--shared`/`--module` 模式）产出一个 wasm 模块：导出该 DSO 的全部函数（统一
  dispatch 入口）、导入共享 `memory`、共享 `table`（或全部导出函数由 adapter
  写表）、携带 reloc/dynsym/dynstr/TLS/init-fini/`DT_NEEDED` 数据段；主程序用
  `x64lang dmain -o main.c6wasm` 生成，跨模块引用编译成“外部符号 → 运行时
  解析”的占位，不静态绑定。验收：`wasm-tools print`/`--dump-rtld` 与
  `readelf -r/--dyn-syms` 逐项一致；两个模块的 import/export 名义检查通过。
- **P2 运行时加载器（B）**：adapter/运行时暴露 `__x64_rtld_load(path, bytes)`
  —— 从固件取 `.c6wasm` 字节 → `WebAssembly.instantiate`（共享 memory/table/
  syscall imports）→ 在 guest 地址空间分配模块窗口 → 应用
  `RELA/RELR/GLOB_DAT/JUMP_SLOT/COPY/IRELATIVE/TPOFF` → 符号入全局作用域 →
  跑 init_array → 返回 handle；`x64_rtld_resolve(handle, name)` 供 `dlsym`；
  跨模块调用经共享函数表（`call_indirect`，统一签名）或 adapter 的 JS 派发
  实现；`dlclose` 引用计数 + fini（wasm 函数表槽不回收）。
  验收：手工构造 stripped ET_DYN `dmain` + `libfoo.so`：
  `dlopen("libfoo.so") → dlsym("foo") → 调用 → 打印预期值`，exit 0；未提供的
  `dlopen("libbar.so")` 返回 NULL + `dlerror()`，不 trap。
- **P3 符号/重定位完整性**：TLS（每模块 `PT_TLS`、`fs` base、
  `TPOFF64/GOTTPOFF/DTPMOD64`）、IFUNC/IRELATIVE、`RTLD_GLOBAL/LOCAL` 作用域、
  `AT_BASE/AT_PHDR` auxv、`init/fini` 顺序（依赖拓扑）；验收同上样例 +
  `--stats` 报告每模块 reloc/TLS 字节。
- **P4 工具链与固件**：`tools/x64-docker-guest.mjs` 读 `PT_INTERP`，在 rootfs
  内递归解析 `DT_NEEDED`，对 main 和每个 `.so` 分别调用 x64lang（`--shared`），
  把 `.c6wasm` 写进固件（例如 `/lib/c6os/<soname>.c6wasm`）并把主程序换成
  `main.c6wasm`；页面/适配器在 `dlopen` 时从固件读字节并实例化。验收：
  `alpine:3.22` 动态镜像 E2E `busybox echo hello` / `--list` /
  `sh -c 'echo hi'`。
- **P5 真实镜像与页面**：`busybox:1.36.1`（动态 glibc 版本）如实标注限制
  （symbol versioning/大量 DSO/TLS）；页面 `upload image` 的固件带 `.c6wasm`
  条目后，`dlopen` 从 OPFS 缓存起的固件里取模块字节，不重新编译。

## 3.1 代码审计结论（2026-12-06，只读审计）

当前 `/home/winger/x64lang` 的 M2 模型与 B 路线的差距，按代码位置列（详见审计报告）：

- **函数 ABI 已经统一**：每个 lift 产物是 `define internal void @<name>(ptr %st)`
  （`src/x64/lift/dispatch.c6:397-399`），`_start` 例外；因此跨 wasm 模块的
  `call_indirect` 只需一种签名 `(i32)->void`，`%st.rip` 的 block 恢复语义不变。
- **跨 DSO 调用是 lift 期静态绑定**：`lower/int.c6:543-545` 直接
  `call void @x64_m<id>_...(%st)`；未定义符号在 `link/relocs.c6:99-100` 直接
  `err(UNDEF)`，缺库在 `link/deps.c6:246-248` 直接 `err(MISSING)`。
- **间接调用是一张全程序表**：`@x64_dispatch_addr/_fn/_kind` 是 `private`
  数组（`dispatch.c6:66-102`），落后于模块之外的地址一律 reason-4 trap
  （`dispatch.c6:213`）。
- **单 wasm 假设**：`@x64_addr` 是编译期 if-chain（`lift/addr.c6:23-44`），
  `@x64_mod_count/names/base/size` 是定长全局（`lift.c6:445-486`），
  `x64_mod_*` 在运行时是 weak extern（`x64_runtime.c:1471-1497`）。
- **运行时 `dlopen` 现在只激活已 lift 的 id**：未知路径返回
  “not lifted”（`x64_runtime.c:1685-1753`）；`AT_BASE` 写死 0。
- **`--module`/`--shared` 不存在**；DSO 输入先被 `lf_collect_entry` 的
  “e_entry 必须是 sized function”（`lift/scan.c6:71-98`）拒绝。
- **访存模式**：plain 模式 `@x64_addr` 返回模块全局指针 + 编译期 offset；
  只有 soft-MMU 模式（`@x64_mmu_*` 窗口表 + `x64_mmu_map`）能在运行时映射
  新模块。**B 路线以 soft-MMU 为基线**。
- **wasm 侧不能自己实例化 wasm**：运行时只经 `env` 导入到宿主
  （`js/core.mjs:9-21,816-980`），且当前链接用 `--export-memory` 而非
  `--import-memory`；B 路线要求 `--import-memory` + `--import-table`，
  宿主用同步的 `new WebAssembly.Instance(new WebAssembly.Module(bytes))`
  在 `dlopen` 导入里完成实例化。

### 工作项（按风险排序）

1. **L 运行时窗口表**：把 `@x64_addr/@x64_probe` 的静态 if-chain 改成
   `@x64_win_base/_ptr/_size/_count` 运行时表 + `x64_win_add()`；`lift/addr.c6`
   改写，`lf_window_row` 变初始化器。验证：`tests/run.sh`、`tests/m2_runtime.sh`
   的 bad-address/probe 腿不变，默认产物 hash 不变。
2. **L 跨实例 dispatch**：共享导入 funcref 表（`-Wl,--import-table`）+ 每模块
   导出 `x64_module_register(table_base)`；`__x64_call` 改为 addr→slot 运行时
   映射 + `call_indirect`（slot 表由加载器写入）。文件：`lift/dispatch.c6`、
   `scripts/build-wasm.sh`。验证：新增 `tests/m4_dso_wasm.sh` + 既有间接调用
   样例。
3. **M 延迟符号**：`--module` 下 `err(UNDEF)`/`err(MISSING)` 改成 import 行
   （名字、重定位偏移、绑定），由加载器解析。
4. **M CLI 与产物拆分**：`--module` 允许无 entry、跳过主程序专用全局与
   `@_start`，按模块导出 reloc/dynsym/TLS/init-fini/needed。
5. **M 运行时加载器**：`__x64_dlopen` 改成 `env.__x64_host_load_module(path)`
   同步往返 → 宿主实例化并注册 → `x64_init_module(id)`；`x64_mod_*`/`x64_sym_*`
   改可追加；加载时写 `AT_BASE`。
6. **M 宿主**：`js/core.mjs`/`js/worker-host.mjs` 增加导入、实例注册表、
   共享 memory/table、DSO 的 `x64_module_register` 调用；`WebAssembly.Module`
   同步编译有大小上限，需要 fallback（预编译缓存/`--preload`）。
7. **S 迟加载 TLS**：当前 TLS 整类被拒（`lift/driver.c6:315-333`），
   `DTPMOD64/DTPOFF` 需要 DTV/TP，属新增实现；第一里程碑可明确标为非目标。
8. **S 构建产物 `.c6wasm`**：wasm + 自定义 section（soname/needed/exports/
   init-fini/reloc rows），`-Wl,--import-memory,--import-table,--global-base`，
   验收两次构建字节一致。

### 两个硬问题的结论

- **(a) 共享导入表 + `call_indirect`** 优于 JS 宿主派发：现有签名已统一为
  `(i32)->void`，表项可像今天的 `@x64_dispatch_addr` 一样按 guest 地址排序，
  block 恢复语义不变；宿主派发每次间接调用都要过 JS 边界且无法表达 trampoline
  block 恢复。需要新增的只是“每个 lift 函数注册一个表槽”。
- **(b) 迟加载模块的放置与 TLS**：放置必须走 soft-MMU（`x64_mmu_map` 窗口表），
  plain 模式做不到；TLS 是全新实现（TP/DTV/`DTPMOD64`），第一里程碑不做。

### 前置补丁（必须先应用）

`/home/winger/x64lang` 目前只带 `stripped-entry.patch` + `lift-opcode-gaps.patch`；
`tools/x64lang/patches/` 里的 `dt-relr.patch`、`tls.patch`、
`softmmu-ceiling-windows.patch`（及 `tests-dt-relr-cache.patch`）在那棵树上尚未应用。
2026-12-07 在一份打过这四个补丁的快照（`/tmp/base-x64lang` 的副本）上实测：
`DT_RELR` 报错消失，真实 musl `libc.so` 的 lift **越过了** DT_RELR/stripped
入口，停在其中一条未建模的 SSE2 指令上（`f2 48 0f 2d`，`llrint`），随后是
DSO 的函数边界问题——transcript 与尺寸见 `docs/x64lang-dynamic-linking.md` §3–§5。
所以 B 路线的第 0 步（DT_RELR）已完成，真正的门槛是 DSO 的代码覆盖与边界。

## 3.2 第一个可用里程碑（M1）

`libfoo.so`（stripped、`-fPIC`、导出 `foo`、引用未定义 `bar`）：
`x64lang --module libfoo.so -o libfoo.ll` → 独立 `.c6wasm`；主程序
`x64lang dmain -o main.ll` 不静态链接 libfoo；宿主在 `dlopen("libfoo.so")` 时
实例化 libfoo 模块，共享 memory/table，加载器应用 reloc、解析 `bar`、跑 init、
`dlsym("foo")` 后调用并打印预期值；`dlopen("libmissing.so")` 返回 NULL +
`dlerror()` 不 trap。M1 完成后再接真实 alpine 动态镜像。

## 4. 风险

- **wasm 限制**：B 路线要求共享 `WebAssembly.Table`、跨模块 `call_indirect`、
  内存导入；每个 DSO 的 syscall/imports 要在 adapter 里重复接线，且 wasm 表大小
  与函数索引稳定性是硬约束（lift 输出需要稳定的表布局）。
- **TLS/IFUNC/符号版本**：glibc 仍是最难（symbol versioning、`STT_GNU_IFUNC`
  在 stripped 下的解析）；先把 musl 动态路线打通，glibc 如实标注限制。
- **延迟绑定**：wasm 里没有真正的 lazy PLT（代码已编译），`JUMP_SLOT` 在
  `x64_rtld_load` 时一次填完（等价 `BIND_NOW`）；`LD_BIND_NOW`/`RTLD_LAZY`
  只影响诊断输出，不影响结果。
- **语义差异**：真实 ld.so 的构造顺序、`dlopen` 时机、`RTLD_GLOBAL/LOCAL`
  作用域、`dlclose` 卸载语义都需明确文档化；第一阶段以“busybox/hello/插件”
  级别验收。
- **体积**：带 rtld 数据的产物 + 多个 DSO 的文本段会放大 wasm（当前静态 busybox
  已 43 MB）；需要 `--strip-rtld` 与按需模块。

## 5. 影响文件（预估）

- lift/link：`src/x64/link/{model,deps,relocs,synth}.c6`、`src/x64/lift/{driver,discover,dispatch}.c6`、
  `src/x64/elf.c6`（导出 dynsym/TLS/needed）、`src/main.c6`（`--emit-rtld`）。
- 运行时：`wasm/x64_runtime.c`、`wasm/x64_mmu.c`（模块窗口映射）、新
  `wasm/x64_rtld.c`、`wasm/x64_dl.c`（syscall 侧 `dlopen`/`dlsym` 桥）。
- 工具/页面：`tools/x64-docker-guest.mjs`、`tools/x64lang/build-guest-fast.sh`
  （定义/链接新 C 文件）、`web/x64-alpine/web/adapter.mjs`（B 路线的模块实例化）、
  固件 packer（保留 `.so`）。
- 测试：`tests/`（构造动态对、dlopen 插件）、`tools/x64-docker-guest.test.mjs`
  （动态镜像用例）。

## 6. 先做的验证（spike）

1. 用手工构造的 `dmain`+`libfoo.so`（ET_DYN、stripped、`dlopen`/`dlsym` 调用）
   跑通 P2 的最小闭环，确认运行时 reloc/symbol 数据够用；
2. 用 alpine 动态 `/bin/busybox` + `libc.musl-x86_64.so.1` 检查 P1 的产物
   （TLS/`AT_BASE`/IFUNC 缺口清单）；
3. 评估 P4 的表共享方案（一个 `WebAssembly.Table` + 两模块 `elem` 段）
   在 Node 里能否成立，给出 adapter 改动清单。