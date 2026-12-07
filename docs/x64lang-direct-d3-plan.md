# 直出后端 D3（program model）：分阶段施工计划

**目标**：让 x64lang 的直出 wasm32 后端（`--backend=direct`，纯 c6，不经过
LLVM IR / clang / wasm-ld / wasm-opt）能处理**带 `PT_INTERP` + `DT_NEEDED` 的动态
程序**——alpine:3.22 镜像自带的 `/bin/busybox` + `libc.musl-x86_64.so.1` 这类——
最终用零 clang 的产线跑出与 IR 链同样的 guest ABI。

**为什么现在做**：静态 busybox 的直出已经实测跑通（`unsupported_insns=0`，
43,040,503 B，`echo hello` / `--list` 404 行与 native 逐字一致 / `sh -c` 全通，
见 `docs/x64lang-dynamic-linking.md` §12）；唯独动态程序被 `src/main.c6::run_direct()`
按名拒绝（`--lib`、`--lib-path`、`--module`、`--rtld`、`--table-base`、`--program-module`），
所以只要目标程序是动态的，产线仍然必须回落到 IR+clang。

## 0. 现状锚点（lifter `main` `51efc9f`，以下行号为实测）

| 事项 | 现状 |
|---|---|
| 拒绝点 | `src/main.c6:1402`–`1412`：`--lib/--lib-path belong to the IR path's program model (D3)`、`--module/--rtld/--table-base describe IR loader metadata (D3)`、`--program-module is an IR-path link mode…` |
| 可复用的连接器 | `link_assign_bases` / `link_build_scope` 在直出分支里已经调用（`src/main.c6:1619`–`1626`）；`DT_NEEDED` 解析 `src/x64/link/deps.c6:263,324,398`；TLS 布局 `src/x64/link/tls.c6:63` |
| 多模块计划 | `lift_plan`（`src/x64/lift/dispatch.c6:959`）已按模块拼接函数，`PlanFunc.mod` 存在；`dispatch.c6:1020` 注释写明 "one module until D3" |
| 单 ELF 假设 | `WImage{Elf*}`（`src/x64/wasm/module.c6:299`）、`wm_layout`(:341)、`wm_exec_section_at`(:425)、`wm_bytes`(:440)、`wm_data_image`(:1327) 全部只认一个 ELF |
| 重定位 | `src/x64/wasm/*.c6` 里只有注释，引擎不存在 |
| 跨模块调用 | 直出模块自包含（`wm_fn_index:564`、`wm_fn_slot:580`）；IR 侧的形态是 `@x64_rtld_slot_*`（`src/x64/lift/dispatch.c6:27`–`49`） |
| 装载器元数据 | 直出只导出 `memory`/`_start`/`__w_win_table` + 2 个 global；IR 侧在 `src/x64/lift.c6:539`–`574` |
| 窗口表 | 可复用：`W_WIN_MAX=16`、≤16 MiB/模块（`module.c6:166`–`180`），动态程序只需要 7 行 |
| 寄存器/%fs | 直出模块用自己的 `fs_base` global 回答 `arch_prctl`（`module.c6:702`–`734`），**还没有人写 `%fs:0`（TCB）** |

估算：**1,500–2,500 行 c6**（主要在 `module.c6`/`lower.c6`），加上宿主侧装载器；
2–4 周。不是"接线"。

## 1. 分阶段（每阶段独立可验收，串行推进）

### S1 — 外壳：接受 `--lib`，产出多模块计划（不发射跨模块代码）

- **改动**：`run_direct()` 不再拒绝 `--lib/--lib-path`；调用 `load_libs` +
  `link_resolve_needed`（IR 分支现在就在做这两步）；`--stats` 增加
  `modules=<n> relocs=<n>`；跨模块发射仍拒绝，但错误改成具名缺口
  （`d3: multi-module emission not implemented (needs the guest-addr resolver)`）。
- **验收**：
  - `x64lang <动态busybox> --lib <libc.musl> -o /tmp/x.wasm --soft-mmu --stats`
    → 不再因 flag 报错，`--stats` 打印 `modules=2 relocs=<非0>`；
  - 静态 busybox 的直出产物**逐字节不变**（`--argv busybox,--list` 前后 sha256 相同）；
  - `tests/run.sh` 直出用例全绿。
- **风险**：`load_libs` 会把 DSO 的 `.text` 也交给 `lift_plan`，S2 之前必须只计划、不发射。

### S2 — 多模块镜像与地址解析

- **改动**：`WImage` 改成按模块索引（`wm_layout/wm_exec_section_at/wm_bytes/wm_data_image`
  接受 module id）；数据镜像按 base 拼接（等价 IR 侧的 `@x64_mod_<i>`）；函数按
  `PlanFunc.mod` 分派到各自模块的代码段。
- **验收**：多模块程序能发射，静态程序产物不变；`--survey` 对动态 busybox 报告
  每模块的 `direct/refused` 比例；`direct_host.mjs` 的四个 fixture 全绿。

### S3 — 重定位引擎（RELATIVE / GLOB_DAT / JUMP_SLOT）

- **改动**：为每个模块发射重定位表（`__w_reloc`），模块初始化时落地；PLT 槽位
  对应窗口/共享表；`R_X86_64_*` 只做 `link` 已解析的那几类，其余具名拒绝。
- **验收**：musl 的 `_start` 能跑到 `__libc_start_main`（当前报
  `R_X86_64_JUMP_SLOT … '__libc_start_main', which no module defines` 的早期失败消失）；
  `--stats` 的 `relocs=` 与实际表项数一致。

### S4 — 跨模块调用与装载器元数据

- **改动**：共享 imported table（`env.__indirect_function_table`）+ slot 映射；
  跨模块 `call_indirect`；发射与 IR 同形的元数据块（`__x64_host_load_module` 可读），
  导出 `memory/_start/__w_win_table` + 模块表。
- **验收**：两模块互调跑通（fixture：exe 调 DSO 里的函数）；`--module --rtld
  --table-base 4096/8192` 不再被拒；`tools/x64-docker-guest.mjs` 的 `--dry-run`
  可以对动态镜像打印直出 argv。

### S5 — TCB 与 argv

- **改动**：初始化 `%fs:0` 的 TCB（`arch_prctl` 已有 `fs_base`）；`--argv` 对动态
  入口同样烘进初始栈。
- **验收**：musl 的 `__stack_chk_guard` GOT 槽读到非 0（IR 侧的 G1 缺口在直出侧
  同源）；`echo hello` 通过。

### S6 — 端到端：镜像自带的动态 busybox

- **验收**（全部零 clang，`PATH` 里没有 clang）：
  1. `x64lang <image>/bin/busybox --lib <image>/lib/libc.musl-x86_64.so.1 -o bb-dyn.wasm --soft-mmu --stats`
     → `unsupported_insns=0`，`modules=2`；
  2. `echo hello` / `--list` / `sh -c 'echo hi'` / `df -h`（宿主提供文件系统时）与
     Docker `alpine:3.22` 逐字一致；
  3. `tools/x64-docker-guest.mjs` 的产物与页面都能启动它。

## 2. 与其它工作的关系

- **不阻塞**：动态 boot 的 IR 路修复（`tools/x64lang/patches/{tls-tcb,dyn-fnpointer-seed,
  loader-seed-musl-dso-list,native-argv0}.patch`）继续独立推进；D3 完成后它们只作为 IR 路的记录。
- **顺序依赖**：S1→S2→S3→S4→S5→S6 严格串行（同一批文件），不要并行开两个阶段的工人。
- **体积是第二道坎**：静态直出 43.0 MB（gzip 3.5 MB）对 11.35 MB（gzip 1.83 MB），
  动态程序只会更大。S6 之后必须先做体积优化（文档 `docs/x64lang-wasm-backend.md`
  的 D5：outline 软 MMU、窗口免翻译、常量折叠），否则页面下载不可接受。

## 3. 交付方式（本仓库约定）

- 每个阶段产出 `tools/x64lang/patches/d3-s<N>-*.patch`（`diff -Naur`，对 lifter
  `main` `51efc9f` 的干净副本 `-p1` 可应用），并附一条可复现的验收命令；
- 本仓库**不直接改** lifter 仓；工人在 `/tmp` 的快照副本里改、在快照里测；
- 每阶段验收命令必须能在 `PATH` 无 clang 的环境下跑通（除 S6 明确要宿主文件系统）。

## 4. 风险与止损点

| 风险 | 止损 |
|---|---|
| 单个阶段超出预估（尤其 S2/S3） | 每阶段先交"能拒绝、不静默出错"的最小增量，再补实现 |
| 产物体积继续膨胀 | S3 前先测一次 `--soft-mmu` 的 gzip 体积曲线；超过 6 MB gz 就先做 outline |
| 直出与 IR 的 ABI 分叉 | 每阶段用同一 fixture 跑两条后端，逐字节比较 stdout/exit code，不一致即回退 |
| 页面上线压力 | 页面默认仍用 IR 产物；直出产物只走 `?guest=` 覆盖通道，直到 S6 通过 |
