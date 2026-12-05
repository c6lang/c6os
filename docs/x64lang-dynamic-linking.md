# x64lang 动态链接库 / 动态镜像支持（安排）

目标：让 `tools/x64-docker-guest.mjs` 能接受任意 x86_64 Docker 镜像（含
`PT_INTERP` + `DT_NEEDED` 的动态可执行文件），用 x64lang 把 main + 依赖
`.so` 一起 lift 成多模块 c6os wasm guest，页面可直接上传运行。

## 现状（已具备）

- x64lang M2 多 DSO 程序模型：`--lib <path>`（可重复，最多 16 模块）、
  `--lib-path <dir>` 按 `DT_NEEDED` 查找、`--lift-all`；模块 0 主程序，
  DSO 模块 `0x10000000 + id*0x01000000`，每模块 ≤16 MiB。
- 跨模块符号解析、GOT/PLT、COPY、IRELATIVE/IFUNC、init/fini 顺序、
  `dlopen` 预 lift 模块；运行时 `x64_mod_names` / `x64_init_module`。
- 运行时**没有 interpreter/dynamic loader**：`AT_BASE=0`；正确路线是
  lift 期把 main + `.so` 静态绑定，而不是在 wasm 里实现 ld.so。

## DT_RELR 已支持（patch，2026-12-05）

alpine 动态 `/bin/busybox`（musl，`PT_INTERP=/lib/ld-musl-x86_64.so.1`，
`DT_NEEDED=libc.musl-x86_64.so.1`）最初报：

```
x64lang: .../bin/busybox: DT_RELR is not supported;
         relink with -Wl,-z,nopack-relative-relocs
```

现在 `src/x64/elf.c6` 已解析 `DT_RELR`/`DT_RELRSZ`/`DT_RELRENT`，按 gABI
解码 packed 表（地址字 + bitmap 字）为 `R_X86_64_RELATIVE` 行，追加到
`@x64_apply_relocs` 的扁平 Reloc 数组；`--soft-mmu` 运行路径无需改动。
验证：`c6c -I src -test src/x64/elf.c6` → 17/0；真实表与 readelf 一致
（busybox 1058 槽、musl libc 82 槽、glibc PIE 字节级）；busybox lift 不再
报 DT_RELR。patch：`tools/x64lang/patches/dt-relr.patch`。

## 下一个缺口：stripped ELF 入口

lift 现在报 `entry point is not the start of a sized function at 0x6ed1`；
`fix-start-sym.py` 因无 `.symtab` 无法修（exit 3）。需要让 `e_entry`、
`DT_INIT`/`DT_FINI`/`DT_INIT_ARRAY`、IFUNC resolver 在没有符号时合成函数
种子，由既有 CFG 解码。这是“任意 Docker 镜像”的关键一关（官方镜像几乎都
是 stripped）。

## M2 验证结果（sub-42）

**正面对照**：手工构造的真实动态对（`dmain` ET_DYN + `PT_INTERP` +
`NEEDED libfoo.so`，`libfoo.so` 导出 `foo`）经
`--lib libfoo.so --lift-all --soft-mmu` → modules=2、relocs=1、exports=1，
wasm 在真实 Node host 上 exit 0、stdout 15 字节逐字节一致。**M2 核心机制
成立**（lift exe+DSO、跨模块符号解析、无 loader 运行）。

**stock 镜像仍不可直接消费**（全部 lift 期失败，无 IR）：

1. DT_RELR（已由 `src/x64/elf.c6` patch 解决，见上）；
2. **Stripped 种子**：`e_entry`（busybox `0x6ed1`）与内部直接调用目标
   （musl `__syscall_ret` = libc+`0x4229a`，无 dynsym）没有 sized 函数符号；
   入口由 sub-45 处理，内部 call 目标还需在 `src/x64/lower/plt.c6` /
   `src/x64/lift/discover.c6` 合成有界函数；
3. **TLS**：每模块 `PT_TLS` 镜像、真实 `fs` base、
   `R_X86_64_TPOFF64/GOTTPOFF/DTPMOD64/DTPOFF64`（glibc 已实测
   `TPOFF64 needs symbol`，musl libc 同样需要）；
4. **musl 动态启动 prelude**：`AT_BASE` 现为 0（无 loader 模型），musl 的
   `__libc_start_main` 期待 ld.so 已设置 `libc.auxv`/TLS/RELRO；需要合成
   prelude 或 lift interpreter 的 init；
5. **SONAME 匹配**：`DT_NEEDED` 要按 SONAME 匹配（zig hello 是
   `NEEDED libc.so`，alpine libc 的 SONAME 是 `libc.musl-x86_64.so.1`）；
6. **glibc 按现设计不可达**：除 1–5 外还需 `STT_GNU_IFUNC` 符号查找与
   symbol versioning（README 明确 M3 不支持）——如实标注，不承诺。

## 分阶段

1. **DT_RELR 支持**（已完成，见上）
   - `src/x64/elf.c6` 解码 packed 表为 `R_X86_64_RELATIVE` 行；
     `@x64_apply_relocs` 现有路径直接消费，runtime 无需改。
   - 已知边界：静态 `SHT_RELR`（无 `PT_DYNAMIC`）不解析；`RELOC_MAX=8192`
     同时约束 RELA+PLT+RELR。
1b. **Stripped ELF 入口**（进行中，sub-45）
   - 对无符号的 `e_entry`、`DT_INIT`/`DT_FINI`/`DT_INIT_ARRAY`、IFUNC
     resolver 合成函数种子（未知大小，由 CFG 解码到终止指令/上限），
     不改 unstripped 路径。
   - 验收：alpine stripped `/bin/busybox` + musl libc lift 成功并 boot 后
     `busybox echo hello` / `--list` / `sh -c 'echo hi'`。
2. **静态多 DSO 启动验证**
   - `x64lang busybox --lib libc.musl-x86_64.so.1 --lift-all --soft-mmu` →
     link → 在 x4d adapter 跑 `busybox echo hello`、`--list`、
     `sh -c 'echo hi'`。
   - 若 trap，按 `x64_last_trap` 的 address/module/offset 定位：PIE base、
     auxv/AT_BASE、TLS（`fs:`）、IFUNC/IRELATIVE、versioned symbols、COPY、
     `__libc_start_main` 指针。
3. **Docker 动态镜像管线**
   - 扩展 `tools/x64-docker-guest.mjs`：读 `PT_INTERP`，在 rootfs 内解析
     interpreter 与 `DT_NEEDED`（递归，去重，≤16 模块），自动
     `--lib`；`--lib`/`--lib-path` 可手动覆盖；缺库/超模块/glibc 给明确
     错误。
   - 输出 guest wasm + 可选 `.c6img.gz`（rootfs 供运行时 dlopen/数据）。
4. **运行时补齐（按需）**
   - musl 优先；glibc 的 TLS/符号版本/大量 DSO 可能需额外工作。
   - 模块窗口 ≤16 MiB、≤16 模块是硬限制；超限要报错而不是静默。
5. **页面/固件集成**
   - 页面 guest wasm override（上传或打包），与已有 `.c6img.gz` 上传
     组合；验收：任意静态/动态镜像 → 页面 boot → 运行其二进制。

## 验收命令（草案）

```
node tools/x64-docker-guest.mjs alpine:3.22 --exe /bin/busybox \
     --out /tmp/busybox-dyn.wasm --json
GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-top-ifconfig-node.mjs
```

## 风险

- DT_RELR 只是第一关；musl 的 TLS/IFUNC 与 glibc 的符号版本可能继续阻塞。
- x64lang 的静态绑定语义与真实 ld.so 不完全等价（构造顺序、`dlopen`
  时机）；以 busybox/hello 级别验收为第一阶段目标。
- 动态镜像的 rootfs 仍需随固件提供（`.c6img.gz`），否则运行时缺库。
