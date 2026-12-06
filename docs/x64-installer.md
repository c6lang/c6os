# 安装器：把 x64 程序安装成 wasm 程序

## 目标

让「安装」直接产出可运行的 wasm 模块：安装器把 x64 ELF（静态程序、PIE
程序、共享库）翻译成 `.c6wasm` 模块，写进内容寻址的存储和清单（manifest），
运行时由 loader 负责实例化、`exec`/`dlopen`。也就是说：**安装 = 翻译 + 缓存**，
安装完之后 guest 里跑的是 wasm，而不是 x64。

这是直出 wasm 后端的自然产物，但**不依赖**直出后端：当前的 IR 链
（`--module` + `--rtld`，已在 x64lang `6b816fc` 落地）就能做第一版安装器；
直出后端（D1…D5）成熟后把翻译器换掉即可，产物/清单/loader 契约不变。

## 三种生产者（同一套产物与契约）

| 生产者 | 何时翻译 | 优点 | 缺点 |
|---|---|---|---|
| 构建农场（预编译） | 打包/发布时 | 用户零翻译成本；可复现 | 需要发布基础设施；要匹配工具版本 |
| 宿主安装器 | `install` 时 | 任意 x64 包立刻可用 | 安装耗时（可缓存、可并行） |
| 页内翻译 | 上传/首次启动时 | 无需宿主 | 翻译器要编成 wasm 在浏览器跑；CPU 成本更高 |

页面策略：先按内容哈希查预编译产物/OPFS 缓存，miss 才本地翻译。

## 产物

```
.c6wasm                 一个 x64 ELF 翻译出的 wasm 模块（程序或 DSO）
manifest.json           安装清单
```

`manifest.json`（版本化，`c6os-modules/1`）逐条记录：

| 字段 | 含义 |
|---|---|
| `path` | 包内绝对路径（`/bin/busybox`），运行时按此查找 |
| `kind` | `program`（有 `_start`）或 `dso`（可 dlopen） |
| `soname` / `needed` | 动态链接信息，loader 的解析键 |
| `module` | `.c6wasm` 的相对路径 |
| `elfSha256` | 输入 ELF 的内容哈希（缓存键） |
| `tool` / `toolVersion` / `flags` | 翻译器身份与选项，缓存键的一部分 |
| `abi` | guest ABI 版本（内存/表/导入导出约定） |
| `imports` | 该模块需要的 host 导入（`linux.syscall`、`__x64_host_*`） |
| `verified` | 冒烟测试是否通过（可选） |

缓存布局：`<store>/<elfSha256>/<toolVersion>-<flagsHash>/module.c6wasm` +
`meta.json`。翻译是确定性的，所以同一 key 命中即复用；安装器不重复翻译。

## 安装流程

1. 扫描 rootfs（目录或 `.c6img`），按 ELF magic 找候选；`readelf` 级别判断
   `ET_EXEC`（无 `PT_INTERP` 的静态程序 / 有 interp 的 PIE 程序）与
   `ET_DYN`（有 `DT_SONAME`/被 `NEEDED` 引用的共享库）。
2. 为每个 ELF 生成翻译任务：静态程序 → 整程序模块（`_start` + 导入
   memory/table）；DSO → `--module`（导出符号 + 导入表桩）；PIE → 同 DSO 但入口
   为 `_start`。
3. 并行翻译（`--jobs`，按 CPU 数），结果写入内容寻址缓存；失败/未支持要
   进清单的 `failed[]`，不能静默丢。
4. 合并 `manifest.json`，写索引；可选 `--verify`：程序跑
   `--help`/`--version` 冒烟，DSO 做 `dlopen`+`dlsym` 冒烟，记录 `verified`。
5. 运行时：loader 按 `path`/`soname` 查清单 → 读 `.c6wasm` →
   共享 memory/table 实例化 → `exec` 走 `_start`，`dlopen` 走
   `x64_rtld_register_module` + 重定位。

## 与现有机制的接口

- x64lang：`--module`（条目无入口发现、外部进程窗口、`FX_IMPORT`、模块元数据）
  与 `--rtld`（`x64_rtld.c`、`__x64_host_load_module`、`AT_BASE`）已落地。
  安装器只需要再加「整程序模块」发射（`--program-module`，`_start` 导出、
  `--import-memory/--import-table`）。
- adapter：`__x64_host_load_module` 现在从 firmware 读 `.c6wasm`；安装器把模块
  写进同一份内容寻址存储即可，无需改 host 契约；`guestTableSlots` 与统一
  memory 尺寸由安装清单约束。
- 固件：`c6os-x64-alpine-image/1` 只装 x64 文件；模块清单与 `.c6wasm` 作为
  并列条目（`kind: module`）或独立目录 `c6os-modules/`，格式版本递增。

## 诚实边界

- wasm 不能在 guest 里运行时生成代码；「安装」发生在宿主或页面（宿主工具），
  不是在 guest 内 JIT。guest 内的 `dlopen` 加载的是**已经翻译好**的模块。
- 覆盖率：busybox 静态字节 98.33% 可直出，1.51% 需要整函数回退/拒绝；
  纯 x87/SSE FP 走 trap 或回退，安装清单要暴露这些（`verified:false` 或
  `failed[]` 原因）。
- 真正的限制是 c6os 的系统调用/设施子集（信号、线程、ptrace、inotify、
  `/proc`…），不是翻译本身；安装器要如实报告。
- 体积：粗估 wasm 是 x86 text 的 5.8x（busybox 5.2 MB / gzip ≈ 1 MB），
  安装存储要按此规划，可与 ELF 二选一保留。

## 验收

1. 安装 `busybox:1.36.1-uclibc` 的 rootfs：产出 `manifest.json`，其中
   `/bin/busybox` 为 `kind: program`；guest 从安装后的模块启动并执行
   `busybox echo hello` → `hello`。
2. 安装一组动态程序 + 依赖库（main + libfoo.so）：`dlopen("libfoo.so")` +
   `dlsym("foo")` 调用返回预期值（复用 `demo/rtld-m1`）。
3. 同一输入二次安装：全部命中内容寻址缓存，安装时间 < 首次的 10%。
4. 未支持的 ELF/缺少 NEEDED：进 `failed[]` 并给出可读原因，不静默跳过。
5. 安装清单与模块的 sha256 可复现（同工具版本、同 flags、同输入）。
6. 报告：安装耗时（并行度）、模块总体积、缓存命中率、失败清单。