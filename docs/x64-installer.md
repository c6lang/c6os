# 安装器：把 x64 程序安装成 c6app（c6wasm 格式）

术语（详见 `docs/c6os-wasm-linux-app.md` §0）：**c6app** = 遵循 c6os-linux ABI
的 c6os 应用（逻辑单位：名字/版本/入口/依赖）；**c6wasm** = c6app 的
wasm-linux-ABI 格式（`.c6wasm` 模块 + 元数据，可被 c6os-wasm-linux 的 loader
直接加载）。安装器的工作是把 x64 ELF 变成 c6wasm 模块并登记成 c6app。

## 目标

让「安装」直接产出可运行的 c6app：安装器把 x64 ELF（静态程序、PIE 程序、
共享库）翻译成 `.c6wasm` 模块，写进内容寻址的存储和清单（manifest），运行时
由 loader 负责实例化、`exec`/`dlopen`。也就是说：**安装 = 翻译 + 登记 + 缓存**，
安装完之后 c6os-wasm-linux 里跑的是 c6app，而不是 x64。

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
| `backend` | 该模块实际用的 x64lang 代码生成器：`ir`（DSO/模块）、`direct`（整程序）、`prebuilt`（来自 c6os-app/1 产物，没跑翻译） |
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

## 后端选择（x64lang `--backend`）

x64lang 默认后端是直出（`docs/x64lang-backend-default.md`），但直出后端**还没有
模块行**：`--module`/`--rtld`/`--table-base` 与 `--program-module` 只在 IR 管线
存在，直出会直接拒绝（`x64lang: --module/--rtld/--table-base describe IR loader
metadata (D3)`；缺口登记见 `docs/x64lang-gap-register.md` 的 B2、B6 与 A8）。
因此安装器按任务选后端，而不是靠 x64lang 的默认：

| 任务 | 命令里的后端 |
|---|---|
| DSO（`--module --rtld`）、`--program-module` | `--backend=ir` |
| 整程序镜像（`_start` + 导出 memory） | `--backend=direct` |
| 预编译 c6wasm（c6os-app/1 产物） | 不翻译，`backend: prebuilt` |

注：x64lang 有 `--program-module` 时（`probeTool` 探测，6b816fc 起）安装器就用它，
所以真机上程序走的是 IR 的 program-module 路径；`direct` 那条见于没有
`--program-module` 的工具所走的整镜像回退。

**没有静默回退**：`--backend` 只在需要对照两条管线时显式传。`--backend=direct`
配上需要模块的任务是用法错误（exit 2），报错里点名每个模块，绝不产出坏产物；
`--backend=ir` 打整程序是逃生口，它只影响产物字节，所以只有「显式且与默认不同」
的后端才进 `flags` 哈希（默认路径的缓存键与切换前完全一致，已有模块缓存照常命中）。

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

## 在 c6os-wasm-linux 里安装（app 安装器）

先对齐模型：**c6os-wasm-linux 本身就是 wasm 环境** = c6os kernel（c6→wasm）
+ wasm-linux ABI + loader + 一组 app 模块。x64lang 把一个 x64 程序提升后得到
的 `.c6wasm` 就是这个环境里可以直接加载的 **c6app**：它不再经过 x64 层，
loader 用宿主 wasm 引擎实例化它，与 c6os kernel 并排运行。

所以「在 c6os 里安装 x64 app」只有两件事：

1. 产出/取得这个 app 的 `.c6wasm`：x64lang 提升（构建农场预编译，或环境内
   现场翻译）；
2. 把它登记进环境（文件 + 清单 + 校验），loader 之后就能加载它。

安装器本身也是环境里的一个 app，做的是**登记**（解包、校验、写清单、建链接），
不需要自己实例化任何东西——实例化是 loader 在启动/`exec` 时的正常动作。
真正受限的只有一点：翻译器不能在运行时凭空生成机器码；而 x64lang 是普通 app，
它输出的是字节文件，不是活代码。

| 模式 | 安装时发生什么 | 需要什么 |
|---|---|---|
| A. 预编译包（主路径） | 包内已是 `.c6wasm`；安装器解包 → 按 `docs/c6os-wasm-linux-app.md` §6 校验 → 写清单/链接 → 完成 | 构建农场产出 `Architecture: c6wasm` 包 |
| B. 环境内翻译（兜底） | 安装器调环境里的 x64lang app：`x64lang --module <elf> -o <out>.c6wasm`，然后同 A 登记；x64lang 自己也是 lift 后的 wasm app | x64lang 的 x64 构建并进镜像；翻译慢 5–30x（lifted 运行） |

C 模式（guest 内的 wasm 解释器）不需要：执行本来就由 loader 做，环境本身
就是 wasm。

### 需要的接口

1. 包格式：`c6os-app/1`（tar，第一个成员 `manifest.json`），应用身份
   （`app.name/version/abi/entry/needs`）与指令格式分离，产物用
   `artifacts[].format` 标识（`x64` / `c6wasm` / 将来的 `arm64`、`riscv64`…），
   详见 `docs/c6os-wasm-linux-app.md` §0.2。同一个 c6app 可以同时带
   `x64` 与 `c6wasm` 两种产物（同 ABI、不同指令格式）；c6os-wasm-linux 的
   `supportedFormats=["c6wasm"]`（没有就现场用 x64 产物提升），真 x64 环境
   选 `x64`。清单的 `app.format` 记录实际安装的格式，并参与缓存键。
2. guest ABI 入口：
   - `c6os_module_install(path, flags) -> handle`：kernel 实现——按
     `docs/c6os-wasm-linux-app.md` §6 校验模块 → 写
     `/usr/lib/c6os-modules` + 清单 → 通知 loader 注册；成功返回可执行
     handle，失败返回 `-ENOENT / -ENOTSUP(<reason>)`（缺 NEEDED、未覆盖的
     指令族、ABI 版本不符）。
   - `c6os_module_exec(handle|path, argv, envp) -> pid`：让 kernel 的 `execve`
     走模块路径，loader 用共享 Memory/Table 实例化并以 `_start` 运行。
   - `c6os_module_list(buf, len) -> n`：已安装模块（供包管理器查询）。
3. 安装器程序本身：静态 x64 ELF（C 写：解析包、校验 sha256、调上面三个入口、
   写 `/usr/lib/c6os-modules` 与 manifest），像 busybox 一样进镜像并 lift；
   这样它和 `apk`/`dpkg` 的差别只是「落盘的是模块而不是 ELF」。
4. loader/adapter：`__x64_host_register_module(desc_ptr)`（登记已校验的模块，
   供 `exec`/`dlopen` 加载）与 exec 时的模块解析；`__x64_host_load_module`
   仍是 `dlopen` 的取字节入口。「预编译优先」的查找在安装器里完成，loader
   只认清单。
5. 签名：安装前必须按 `docs/c6os-wasm-linux-app.md` §8 校验容器签名、每个
   artifact 的 sha256/size/format 与信任策略（默认 `require`）；开发模式
   `--insecure` 必须在清单记 `verified:false, insecure:true`，`strict` 下
   不可用。宿主与 guest 安装器共用同一套规范化规则和测试向量。

### 能跑什么、跑不了什么

- 能跑：包里的 x64 ELF 不依赖未实现的 c6os 设施（信号、线程、ptrace、inotify、
  `/proc` 细节）的程序。安装器要把不满足的依赖列出来，而不是装上一个必然崩的包。
- 跑不了：需要 JIT/自修改代码的程序——翻译是 AOT，运行时不生成代码；原生
  `dlopen` 任意 `.so` 也要求那个 `.so` 被安装成模块（loader 已经支持）。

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