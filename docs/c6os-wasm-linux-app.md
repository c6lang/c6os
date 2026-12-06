# c6app 与 c6wasm：c6os-wasm-linux 的 app 契约

## 0. 术语

- **c6app**：一个**遵循 c6os-linux ABI 的 c6os 应用**——逻辑实体，有名字、版本、
  入口、依赖，运行在 c6os-wasm-linux 里（例如 `busybox`、`sh`、某个服务）。
- **c6wasm**：c6app 的 **wasm-linux-ABI 格式**——`.c6wasm` 文件是一个 wasm32
  模块 + 模块元数据，满足本文 §1–§6 的导入/导出/内存/表/元数据/陷阱契约，由
  x64lang 提升 x64 ELF（或 c6 源码直接编译）产生，可被 c6os-wasm-linux 的
  loader 直接加载。
- 关系：一个 c6app ↔ 一组 c6wasm 模块（程序模块 + 它的 DSO 模块）；安装清单
  同时记录 app 与 module 两个层次。

一句话：**c6app 描述「是什么应用、遵循哪个 ABI」，c6wasm 描述「以什么格式
交付和加载」。** x64lang 的产物永远是 c6wasm；c6app 是安装器和清单层面的单位。

### 0.1 同一个 c6app 的两种指令格式

c6app 是 ABI 层面的单位，它有（至少）两种指令格式，ABI 语义相同、编码不同：

| 层 | x64 格式 | c6wasm 格式 |
|---|---|---|
| 逻辑 | 同一个 c6app（遵循 c6os-linux ABI） | 同一个 c6app |
| 交付物 | x64 ELF（x64 指令） | `.c6wasm` wasm32 模块 + 元数据 |
| 运行环境 | 真 x64 / c6os-native | c6os-wasm-linux（浏览器/Node 的 wasm 引擎） |
| 转换 | `x64lang` 提升 → c6wasm（**单向**） | 不反向转换；要从源码出 x64 格式就用 c6 编译器 |
| 包架构 | `Architecture: x64` | `Architecture: c6wasm` |

所以「在 x64 上的 c6app」就是 x64 指令格式的那一份；安装到 c6os-wasm-linux
时用的是同一 c6app 的 c6wasm 格式。安装器按目标环境的格式取包：有预编译
c6wasm 就装，只有 x64 格式就在环境里调 `x64lang` 现场提升成 c6wasm。

### 0.2 统一容器 + 格式标识

不同 CPU/引擎用不同指令，但**容器与元数据格式统一**，用 `format` 字段标识
交付物是哪一种指令格式。这样一个 c6app 只需要一份「应用身份」（名字、版本、
ABI、依赖、入口），可以有多种指令格式的构建产物，安装器按目标环境选。

容器 `c6os-app/1`（tar，第一个成员是 `manifest.json`）：

```json
{
  "format": "c6os-app/1",
  "app": { "name": "busybox", "version": "1.36.1",
           "abi": "c6os-linux/1", "entry": "/bin/busybox", "needs": [] },
  "artifacts": [
    { "format": "c6wasm", "path": "/bin/busybox.c6wasm",
      "module": { "kind": "program", "soname": null, "needed": [],
                  "memoryBytes": 67108864, "tableSlots": 4096 },
      "sha256": "…", "size": 0 },
    { "format": "x64", "path": "/bin/busybox", "sha256": "…", "size": 0 }
  ],
  "install": { "modulesDir": "/usr/lib/c6os-modules", "links": [] }
}
```

规则：

| 字段 | 取值 | 说明 |
|---|---|---|
| `format`（容器） | `c6os-app/1` | 容器格式版本；变化必须拒绝旧读者 |
| `app.abi` | `c6os-linux/1` | 应用遵循的 ABI；与容器格式正交 |
| `artifacts[].format` | `x64` \| `c6wasm` \| `arm64` \| `riscv64` … | 该产物的指令格式；未知值必须拒绝 |
| `artifacts[].module` | c6wasm 专用 | §2–§5 的模块元数据 |
| `artifacts[].sha256/size` | 任意格式 | 内容寻址与校验 |

选择规则（安装器）：

1. 目标环境声明自己的 `supportedFormats`（有序偏好），例如
   c6os-wasm-linux = `["c6wasm"]`，真 x64 = `["x64"]`，将来的 arm64 运行器 =
   `["arm64","c6wasm"]`（如果它带 wasm 引擎）。
2. 按偏好取第一个存在于 `artifacts[]` 的格式；一个都不匹配 → 拒绝并列出
   包内可用格式（`-ENOTSUP: no artifact for target formats [c6wasm], have [x64]`）。
3. 依赖 `needs` 按**应用身份**解析（与格式无关），每个依赖各自选格式。
4. 选中的格式写入安装清单 `app.format`，并参与缓存键（同 app 不同格式是
   不同产物）。
5. 同一 app 同版本的多格式产物必须来自同一 `app.abi`；ABI 不同就是不同
   c6app 版本，不能混装。

本文定义「c6os-wasm-linux 能加载的 app」到底长什么样。安装器、翻译器
（x64lang）、loader（adapter + `wasm/x64_rtld.c`）三方都按这一份契约对齐；
不符合契约的模块不能标记为安装成功。

术语：`.c6wasm` 就是一个 wasm32 模块 + 它的模块元数据。它**不是**任意 wasm：
必须满足下面的导入/导出/内存/表/元数据/版本要求，才能被 c6os 的 wasm-linux
ABI 加载并执行。

## 1. 版本

| 项 | 值 |
|---|---|
| 模块格式 | `c6os-wasm-linux-app/1` |
| guest ABI 版本 | `abi` 字段，当前 **1**（与 `wasm/x64_runtime.c` 的 `X64_ABI_VERSION` 对齐） |
| 模块清单 | `c6os-modules/1`（`docs/x64-installer.md`） |

加载器必须拒绝 `abi` 不匹配的模块，并给出可读原因
（`-ENOTSUP: module abi 1 != runtime abi 2`），不能尝试运行。

## 2. 导入（imports）

| 导入 | 签名 | 必需 | 说明 |
|---|---|---|---|
| `env.memory` | `memory` | 条件 | 只有在「共享地址空间」模式下必需：主模块定义 memory，其余模块导入同一份；模块也可以是 memory owner（程序模块，见 §2.1） |
| `env.__indirect_function_table` | `table funcref` | 条件 | 同上：共享表时导入；`--table-base` 决定 elem 偏移 |
| `linux.syscall` | `(i64,i64,i64,i64,i64,i64,i64,i64) -> i64` | 是 | c6os-wasm-linux 的系统调用入口（`abi/wasm-linux/wasm_linux_abi.c6`）；返回 Linux 风格 `-errno` |
| `env.__x64_host_load_module` | `(i32,i32,i32) -> i32` | 仅 loader | `dlopen` 时向宿主请求模块字节；返回 `-RTLD_REASON_*` |
| `env.__x64_host_unload_module` | `(i32) -> i32` | 仅 loader | `dlclose` |
| `env.__x64_host_*` | 见 runtime | 可选 | 宿主服务（时钟、随机、stdout sink 等），缺省时 runtime 用内部实现 |

`linux.syscall` 与 `__x64_host_*` 的编号/语义以 `docs/c6os-linux-abi.md` 为准；
安装器只校验「导入名集合 ⊆ 加载器已知集合」，未知导入直接拒绝。

### 2.1 两种内存归属

| 形态 | memory | table | 谁用 |
|---|---|---|---|
| `owner` | 模块自己定义并导出 `memory` | 自己定义并导出 `__indirect_function_table` | 程序模块（`_start` 的入口模块） |
| `shared` | 导入 | 导入 | DSO / 被 `dlopen` 的模块 / 与主程序共享地址空间的程序 |

同一组模块的 memory 必须同尺寸（`--initial-memory/--max-memory` 一致），
表大小 ≥ 各模块窗口之和；安装器把这两个值写进模块清单并做一致性校验。

## 3. 导出（exports）

| 导出 | 签名 | 必需 | 说明 |
|---|---|---|---|
| `_start` | `() -> i64` | 程序模块 | 入口；返回 guest 退出码（或经 `exit_group` 走 syscall） |
| `x64_init_module` | `(i32) -> i32` | DSO/程序 | 参数是模块基址；跑 init/fini 数组与重定位后置位 |
| `x64_fini_module` | `() -> void` | 可选 | `dlclose` 时调用 |
| `memory` | memory | owner | §2.1 |
| `__indirect_function_table` | table | owner | §2.1 |
| 模块元数据全局 | 见 §4 | DSO | loader 解析符号用 |
| 程序自身的导出符号 | 任意 | DSO | `dlsym` 的目标；`x64_slot_lookup` 依赖导出表 |

## 4. 模块元数据（DSO）

`x64lang --module` 已经发射下列全局（变量名固定，类型 `i32`/`i64`）：

| 全局 | 含义 |
|---|---|
| `@x64_module_soname` / `_soname_len` | `DT_SONAME` |
| `@x64_module_base` | 期望基址（仅参考；loader 可重定位） |
| `@x64_module_size` | `PT_LOAD` 覆盖范围 |
| `@x64_module_needed_count` / `_needed_0..n` / `_needed_len_0..n` | `DT_NEEDED` |
| `@x64_module_init_array` / `_fini_array`（含 count） | init/fini 函数指针数组 |
| `@x64_import_count` / `_names` / `_sym` / `_offset` / `_addend` / `_type` / `_bind` / `_stub` | 导入表（符号名、重定位偏移/加数/类型/绑定、桩函数索引） |

loader 校验：元数据长度自洽、`needed` 能在已安装清单里解析、导入表的
`type` 是 loader 支持的重定位类型（`R_X86_64_*` 白名单），否则拒绝。

## 5. 陷阱与错误

- 分派 miss：`@__x64_trap(addr, 4)`（unknown control-flow target）；
- 未建模 x87：`@__x64_trap(addr, 3)`（#UD）；
- 非法 guest 地址：`x64lang: bad guest address 0x%016x width %d`，reason 2；
- 字符串/编号必须与 IR 链完全一致，loader/host 依赖它们做诊断。

## 6. 校验规则（安装器的 `verified` 判据）

1. `WebAssembly.validate` 通过，且 `abi` == 运行时 ABI。
2. 导入集合 ⊆ §2 已知集合；`linux.syscall` 存在（仅程序/DSO 需要时）。
3. 程序模块：导出 `_start` 且签名 `() -> i64`；owner 形态导出 memory/table。
4. DSO：导出 §4 全部必需元数据，长度字段自洽。
5. 共享组内 memory 尺寸一致、表足够大、窗口不重叠。
6. `needed` 闭包在清单内可解析（或明确标记 `optional`）。
7. 冒烟：程序跑一条无副作用命令（`--version`/`--help`），DSO 做
   `dlopen`+`dlsym`；失败进 `failed[]`，不能装成 `verified:true`。

## 7. 三方责任

| 角色 | 责任 |
|---|---|
| x64lang（`--module`/`--rtld`/`--program-module`） | 发射满足 §2–§5 的模块 |
| 安装器（宿主/guest） | 翻译或取得模块，按 §6 校验，写 `c6os-modules/1` 清单 |
| loader（adapter + `x64_rtld.c`） | 按清单解析、共享内存/表实例化、`_start`/`dlopen`、ABI 拒绝 |

任何一方加字段都要同时更新本文件与 `abi` 版本；格式变化必须拒绝旧模块，
不能静默降级。

## 8. 签名（c6os-app 签名）

目标：安装前验证 c6app 的**来源与完整性**；可选加载时校验，防落盘后被篡改。

### 8.1 覆盖范围与规范化

- 签名覆盖**规范化 manifest**（去掉 `signatures` 字段）**加上每个 artifact 的
  `format/path/sha256/size`**。因此签名绑定应用身份、格式集合和全部字节。
- 规范化：JSON 键按字节序排序、无多余空白、UTF-8、数字用最短十进制；
  两遍序列化必须逐字节相同（签名工具与校验器各实现一次，用测试向量对齐）。
- 私钥永不出现在容器里；构建农场在打包最后一步签名。

### 8.2 签名条目

```json
"signatures": [
  { "alg": "ed25519", "keyId": "9f3c…", "sig": "base64…",
    "role": "publisher" }
]
```

| 字段 | 规则 |
|---|---|
| `alg` | `ed25519`（必需支持）；可选 `ecdsa-p256-sha256` |
| `keyId` | 公钥指纹 = sha256(公钥原文) 的前 16 字节十六进制 |
| `sig` | 对 §8.1 摘要的签名，base64 |
| `role` | `publisher` / `repository` / `distro`，供策略区分 |

支持多签（发布者 + 仓库）；策略可要求「至少 N 个可信签名」。

### 8.3 信任库与策略

- 信任库：`/etc/c6os/trust.d/<keyId>.pub`（公钥 + 注释）；吊销：
  `/etc/c6os/revoked.d/<keyId>`（存在即吊销）。
- 策略（`/etc/c6os/install.conf` 的 `signature-policy`）：
  - `require`（生产默认）：无有效签名 → 拒绝安装 `-ENOSIG`；
  - `allow-unsigned`（开发）：警告安装，清单记 `verified:false, insecure:true`；
  - `strict`：所有签名都必须来自信任库且未吊销，且至少一个 `publisher`。
- 首次安装某 keyId 可 TOFU：记入 `/var/lib/c6os/trust.d/seen`，之后换 key 要
  显式确认；key 轮换同时提供新旧两把签名的过渡包。

### 8.4 校验点与错误

| 时机 | 校验 | 失败 |
|---|---|---|
| 安装 | 签名 + 每个 artifact 的 sha256/size/format | `-EKEYREJECTED`（无效/未知 key/吊销）、`-ENOSIG`（策略要求）、`-EBADMSG`（摘要/字节不符） |
| 加载（可选） | 磁盘模块的 sha256 与签名清单一致 | loader 拒绝实例化，错误串带 path 与 keyId |
| 更新 | 同 key 或 TOFU 记录 + 版本回滚检查 | 拒绝并保留旧版 |

错误串必须含 `keyId`、算法与原因；校验代码不得有「验证失败但继续」的分支。

### 8.5 工具

- `tools/c6app-sign.mjs`：`keygen` / `sign` / `verify` / `trust`（Node，ed25519
  用 `node:crypto`），与安装器共用同一个规范化实现（或逐字节对拍的测试向量）。
- guest 安装器：C 版 ed25519 校验（公开领域小实现）+ 信任库读取；`--insecure`
  开发模式必须同时写清单的 `insecure:true`，且 `strict` 策略下不可用。
- 测试必须覆盖：manifest 改一个字节、artifact 改一个字节、换 key、未知
  keyId、吊销、缺签名 + 三种策略、TOFU 首装与换 key。