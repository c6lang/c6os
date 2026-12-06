# 安装器交付报告（host-side installer）

实现 `docs/x64-installer.md` 的宿主安装器：扫描 rootfs 的 x86-64 ELF，翻译成
`.c6wasm`，写内容寻址缓存 + `c6os-modules/1` 清单；运行时由 adapter 的
`__x64_host_load_module` 从同一份清单/存储里解析并实例化（共享 Memory + Table）。

本轮按最终容器规格（`c6os-app/1`，`docs/c6os-wasm-linux-app.md` §0.2 +
`docs/x64-installer.md` 需要的接口 1）把**应用身份**与**产物**分开：一个包 =
一个 app（`name/version/abi/entry/needs`）+ 每种指令格式一个 artifact；安装器按
目标声明的有序 `supportedFormats` 选一个 artifact，把选中的格式记进安装清单
（并进缓存键），`needs` 只按 app 身份解析，与格式无关。

## 1. CLI

```
node tools/x64lang-install.mjs install <dir|.c6app|image-pair|.c6img[.gz]> --out <dir>
  [--jobs N] [--cache <dir>] [--x64lang <path>] [--flags "..."]
  [--target <name>] [--formats a,b] [--verify] [--verify-argv "a b c"]
  [--verify-call SYM] [--firmware out.c6img] [--package out.c6app]
  [--app-entry <path>] [--translator <cmd>]
  [--signature-policy require|allow-unsigned|strict] [--trust-dir DIR]
  [--revoked-dir DIR] [--install-conf FILE] [--insecure] [--quiet]
node tools/x64lang-install.mjs verify-installed <name> --out <dir> [--json]
```

`install <pkg>` 是新的子命令形式；历史上的 `--rootfs <pkg> --out <dir>` 仍等价
（同一份 parseArgv），旧脚本不用改。签名相关选项见 §11。

- `--rootfs`：目录；`c6os-app/1` 包（tar，可 gzip）；`manifest.json`+blob 的镜像
  对（自动识别）；或 `.c6img(.gz)`。目录里出现的 `c6os-app/1` 包也当 app 输入
  展开（一个坏包进 `failed[]`，不影响其它 app）。
- `--out`：`manifest.json` + `modules/<moduleSha256>.c6wasm`（模块按自身 sha256
  寻址，与输入格式无关）。
- `--target` / `--formats`：目标环境及其**有序**格式偏好，默认
  `c6os-wasm-linux` → `["c6wasm"]`；`linux-x64`/`x64` → `["x64"]`；
  `arm64` → `["arm64","c6wasm"]`；`riscv64` → `["riscv64","c6wasm"]`。
  `--formats arm64,c6wasm` 直接给列表（覆盖 `--target` 的名字）。
- `--cache`：默认 `<out>/cache`，布局
  `<cache>/<elfSha256>/<format>-<toolVersion>-<flagsHash>/{module.c6wasm,meta.json}`，
  另存 `<cache>/_elfs/<elfSha256>`（原 ELF 字节，供未来的窗口装载/复验）。
- `--jobs`：并行翻译（默认 CPU 数），任务按路径排序，输出与并行度无关。
- `--verify`：程序镜像用 c6os adapter 真启动（默认 argv `<prog> --help`，
  `--verify-argv` 指定 applet argv）；DSO 在共享 Memory/Table 上做
  `dlopen`+`dlsym`（`--verify-call SYM` 再经表调用并记录 `%rax`）。
- `--firmware`：额外写 `c6os-x64-alpine-image/2` 容器（镜像条目 + 模块声明
  并存；`/1` 读者会以 `EBADMANIFEST` 明确拒绝，不误读长度）。
- `--package` / `--app-entry`：把本次安装的**一个** app 写回 `c6os-app/1`
  包（含 c6wasm artifact，若输入是 x64 则同时带 x64 artifact）；装了多个 app
  时必须给 `--app-entry`。
- `--translator`：用给定命令替换 x64lang+clang（测试用桩，见 §9）。

## 2. 容器 `c6os-app/1`（`tools/c6os-app.mjs`）

tar，**第一个成员必须是 `manifest.json`**，其余成员是各 artifact 的文件
（`artifacts[].path` 去掉开头的 `/`）：

```json
{ "format": "c6os-app/1",
  "app": { "name": "libfoo", "version": "1.0", "abi": "c6os-linux/1",
           "entry": null, "needs": [] },
  "artifacts": [
    { "format": "c6wasm", "path": "/lib/libfoo.so.c6wasm",
      "sha256": "…", "size": 636169,
      "module": { "kind": "dso", "soname": "libfoo.so", "needed": [],
                  "memoryBytes": 67108864, "tableSlots": 4096 } },
    { "format": "x64", "path": "/lib/libfoo.so", "sha256": "…", "size": 13496 }
  ],
  "install": { "modulesDir": "/usr/lib/c6os-modules", "links": [] } }
```

| 字段 | 含义 |
|---|---|
| `format` | 容器格式，只认 `c6os-app/1`；别的版本按名字拒绝（`EBADFORMAT`） |
| `app.name` / `app.version` | 应用身份；版本必填（无版本无法按身份解析 `needs`） |
| `app.abi` | `c6os-linux/1`，与容器格式正交；同一 name@version 只能有一个 |
| `app.entry` | 程序的启动路径（DSO 为 `null`） |
| `app.needs` | 依赖的 app 身份（`name@version` 或 `name`），与格式无关 |
| `artifacts[].format` | `c6wasm` \| `x64` \| `arm64` \| `riscv64`；未知值拒绝 |
| `artifacts[].path` | 包内文件路径；程序用 `app.entry` 作安装路径，库去掉 `.c6wasm` 后缀 |
| `artifacts[].sha256` / `size` | 每种格式都必须有，读完即校验（`EBADHASH`） |
| `artifacts[].module` | 仅 `c6wasm`：module 元数据（kind/soname/needed/memory/table） |
| `install` | 安装动作提示（modulesDir / links），本版只记录不执行 |

五条选择规则与实现落点：

| 规则 | 实现 |
|---|---|
| 1 目标声明有序 `supportedFormats` | `TARGETS` / `resolveTarget()`；`--formats` 覆盖 |
| 2 取第一个匹配 artifact，一个都不匹配则拒绝并列出两边的格式 | `selectArtifact()`：`-ENOTSUP: no artifact for target formats [arm64], have [c6wasm,x64]`；整包输入时 CLI 以退出码 2 终止，目录内包进 `failed[]` |
| 3 `needs` 按 app 身份解析，与格式无关 | `indexApps()` / `resolveAppNeeds()`；本次 run + `--out` 里已装清单合起来解析，缺一个就是 `ENEEDAPP` |
| 4 选中格式记进安装清单，并参与缓存键 | `entries[].format`、`apps[].format`；缓存目录第二段就是格式 |
| 5 同一 app 版本只能有一个 `app.abi` | `checkAppAbi()` 跨已装清单+本次 run 检查，冲突整组拒绝（`EABIMIX`） |

错误码：`EBADFORMAT`（容器版本）、`EBADMANIFEST`（字段/首成员）、`EBADTAR`
（tar 头校验和、成员缺失、截断）、`EBADHASH`（sha256/大小不符）、`ENOTSUP`
（未知 artifact 格式，或目标无匹配 artifact）。

容器自身的可复现性：mtime/uid/gid 全 0、成员顺序 = manifest 顺序，同输入
逐字节相同（D3 有断言）。

## 3. 安装清单 `c6os-modules/1`

```json
{ "format": "c6os-modules/1", "abi": 3, "tool": "x64lang", "toolVersion": "0.4.0-m3",
  "flags": [], "rootfs": ".", "target": { "name": "c6os-wasm-linux",
  "supportedFormats": ["c6wasm"] }, "apps": [ … ], "entries": [ … ], "failed": [ … ] }
```

- `target`：本次安装的目标及其格式偏好（决定了 `entries[].format`）。
- `apps[]`：`name, version, abi, entry, needs[], format, moduleFormat, path,
  module` —— 应用身份的权威记录，`needs` 下次安装时用来解析。
- `entries[]`：`path, kind, format, moduleFormat, app{}, soname, needed, module,
  elfSha256, moduleSha256, size, tool, toolVersion, flags, abi, imports,
  exports[], tableBase, deps[], verified, verify{}`。

`format` = 目标**选中的 artifact 格式**（`c6wasm` = 直接用包里的预编译模块，
`x64` = 由 x64 ELF 翻译而来）；`moduleFormat` 恒为 `c6wasm`，表示存储里放的是
wasm 模块。`kind`：

| kind | 含义 |
|---|---|
| `dso` | `--module --rtld` 共享库（dlopen 目标） |
| `image` | 整程序镜像（`_start`，自带 memory） |
| `program` | 预留：`--program-module`（本版 x64lang 0.4.0-m3 没有该开关） |

`failed[]`：`{path, code, reason}`，`code ∈ {ETRUNCATED, EBADMACHINE, ETYPE,
ENEEDED, ENEEDEDELF, ENEEDAPP, EABIMIX, ENOTSUP, ELIFT, ELINK, …}`；原因可读
（例：`unresolved DT_NEEDED "libc.musl-x86_64.so.1" inside the rootfs`、
`unresolved needs "ghost@9" (no installed app with that identity)`）。清单 JSON
排序固定，二次安装逐字节一致。

缓存键 = `elfSha256`（预编译 c6wasm 用 artifact 自身 sha256）+ 选中格式 +
`toolVersion` + `flagsHash`（kind/flags/依赖）；所以「同一个 app 的 x64 产物」
和「预编译 c6wasm 产物」永远不会互相命中。兼容旧布局：`<elfSha256>/<toolVersion>-<flagsHash>`
（格式段出现之前写的）仍按 x64 命中，升级后重跑不会全量重译。

模块 flags（缓存键的一部分）：DSO = `--module --rtld --table-base=<N>
--import-memory --import-table --initial-memory=67108864 --max-memory=67108864
--global-base=1048576 --linux-abi`；程序镜像 = `--image --export-memory
--linux-abi -DX64_ENABLE_FORK=1`（后者恢复 guest 的真实 `argc/argv`；没有它
runtime 给所有 guest 合成 `argv=["x64lang"]`，`busybox echo` 会报 applet not found）。

## 4. 实测（本机，Node v24.13.1，x64lang 0.4.0-m3）

| 输入 | ELF 字节 | 模块字节 | 首次 | 二次（缓存） |
|---|---|---|---|---|
| `libfoo.so`（demo/rtld-m1），rootfs 输入 | 13,496 | 636,169 | 0.78 s | 23 ms（100% 命中） |
| 同上，`--package` 出包后在 wasm 目标重装 | — | 636,169 | 31 ms（预编译，无翻译器） | 14 ms（100% 命中） |
| 同上，同一个包在 `linux-x64` 目标重装 | 13,496 | 636,169 | 0.78 s（取 x64 artifact 再翻译） | — |
| `ld-musl-x86_64.so.1`（真 Alpine） | 662,120 | — | 78.5 s | — |
| Alpine `busybox-static` 1.37.0（jobs=8） | 1,034,152 | 14,702,712 | 257.3 s | 86 ms（jobs=2，100% 命中） |
| 静态 busybox 的 `c6os-app/1` 包（c6wasm+x64，15,740,928 B）在 wasm 目标重装 | — | 14,702,712 | 132 ms（100% 命中，`tool:none`） | — |

- 二次安装耗时 = 首次的 0.03%（验收要求 < 10%）；预编译包安装与翻译规模无关
  （14.7 MB 模块 132 ms，纯拷贝）。
- 预编译 c6wasm 与翻译结果**同一个 module sha256**（`efd4e059…`），说明包里
  的产物就是本机翻译会产出的字节。
- 模块体积约为 x86 text 的 14.2×（静态 busybox；比文档粗估 5.8× 更差，因为 IR
  链 + `-Oz` 的整镜像重定位开销；gzip 后约 3.4 MB）。
- `/2` 固件（静态 busybox 镜像）：15,737,646 B = blob 1,034,152 + 模块
  14,702,712 + 清单；`parseFirmwareContainerV2` 可读，`/1` 读者明确拒绝。

## 5. 端到端证据

1. **安装后的程序从 guest 启动并执行 applet（验收 1，最接近路径）**
   - `--verify --verify-argv "echo hello"`：`verified:true`，`rc:0`，
     `output:"hello\n"`（c6os adapter 直接启动 14.7 MB 的安装镜像）。
   - 真 shell exec：boot `busybox-sh-uya.wasm`，注入安装清单+模块，
     `/bin/busybox echo hello` → `hello`；`/bin/busybox id -u` → `0`
     （`id` 不在内置 48-applet 镜像里，证明跑的是安装出来的 305-applet 镜像）。
   - **从 `c6os-app/1` 包安装再 exec**：`--rootfs busybox.c6app --target
     c6os-wasm-linux`（100% 缓存命中、`tool:"none"`、不用任何翻译器）→ 同一
     shell 里 `/bin/busybox echo hello` → `hello`、`/bin/busybox id -u` → `0`，
     适配器日志 `exec pid=1 -> installed image /bin/busybox (14702712 B module,
     sha256 efd4e059…)`。裸 `busybox echo hello`（走 PATH）现在也对：execve 的
     `/proc/self/exe` 会映射回当前镜像路径，不再掉回内置 guest。
   - 边界：`/bin/busybox seq 1 3` 在安装镜像内 trap `reason 3 (undefined
     instruction)` @0x40c532 —— 即文档「98.33% 可直出」的 1.51% 回退面。
2. **容器选格式（规则 1/2/4）**
   - 同一个 `libfoo.c6app`：`--target c6os-wasm-linux` 取 c6wasm（31 ms，缓存
     目录 `c6wasm-prebuilt-…`，`entries[0].format="c6wasm"`）；`--target
     linux-x64` 取 x64 再翻译（0.78 s，缓存目录 `x64-0.4.0-m3-…`，
     `format="x64"`）；`--formats arm64` →
     `-ENOTSUP: libfoo.so@0: no artifact for target formats [arm64], have
     [c6wasm,x64]`，退出码 2。
   - 只带 c6wasm 的回装包再给 x64 目标：`-ENOTSUP … have [c6wasm]`（反方向同样
     拒绝，不是静默换格式）。
3. **`needs` 按身份解析（规则 3）**：目录里放 `libfoo@1.0`、`main@1.0`
   （`needs:["libfoo@1.0"]`）、`broken@1.0`（`needs:["ghost@9"]`）三个包 →
   装成 2 个 app、`failed[]` 一条 `ENEEDAPP unresolved needs "ghost@9"`；再单独
   装 `main@1.0` 时用 `--out` 里已装的 `libfoo@1.0` 解析成功（跨 run）。
4. **DSO 的 dlopen + dlsym（验收 2 的一半，真 x64lang）**
   - `--verify --verify-call bar`：共享 Memory/Table 实例化 libfoo，
     `x64_rtld_register_*` 后 `dlsym` 两行、经表调用 `bar` → `rax=35`。
   - 真 Alpine musl DSO 同样通过（`verified:true`，导出符号非空）。
   - adapter `__x64_host_load_module` 全链路（真 lift 的 module-mode caller）：
     能按安装清单解析/实例化/注册，但 caller 传进来的路径指针是它自己的窗口虚拟
     地址，共享内存不覆盖那段 VA 空间，读到的是乱码 → 按设计进
     `moduleLoadErrors`（`ENOTFOUND`）。这是 gap 3 的同一个缺口，不是静默失败。

## 6. 与 `/2` 固件、旧读者的兼容

- `image-firmware.mjs` 新增 `FIRMWARE_FORMAT_V2`、`validateModules`、
  `parseFirmwareContainerV2`、`serializeFirmwareContainerV2`、
  `parseFirmwareContainerAny`（页面/缓存的兼容入口：按 manifest.format 分派）。
- `parseFirmwareContainer`（`/1`）对 `/2` 首字节即拒绝：
  `EBADMANIFEST: container format is ".../2", but this reader only understands ".../1"`。
- `image-cache.mjs` 的格式校验允许 `/1` 页面接受 `/2`；显式 pin 的格式仍严格。
- 没有模块的固件行为与今天逐字节一致（`moduleStore` 为空 → `_installedProgramFor`
  返回 null → 走内置 guest）。
- 安装清单新增的 `target`/`apps`/`format`/`moduleFormat` 只增不改；只读
  `entries[]` 的旧读者（adapter `createModuleStore`）照旧工作。

## 7. 运行时（D2）

- `createModuleStore` / `resolveInstalledModule`：接受 `/2` 清单 `modules[]`
  或安装清单 `entries[]`，外加 `modules` Map/Object 或 `modulesBlob`；查找顺序
  SONAME → 精确 path → basename；错误码 `ENOSTORE/EBADPATH/ENOTFOUND/ENOBYTES`，
  消息可读。
- `__x64_host_load_module`：解析 → `new WebAssembly.Module` → 与调用者同一
  Memory/Table 实例化（`env.memory`、`env.__indirect_function_table`、`env.__x64_host_*`、
  `linux.syscall`）→ reactor 顺序（`_initialize()` 如有，再 `x64_init_module(0)`）→
  经调用者 `x64_rtld_register_module/register_export/finish_module` 注册，失败返回
  负原因（1 NOTFOUND / 2 BADBYTES / 3 LINK / 4 REGISTER / 5 INIT / 6 NOHOST / 7 INTERNAL），
  并写入 `moduleLoadErrors`（不静默 ENOENT）。
- exec：`_createGuestProcess` 接受 `spec.module`；`_runProcessInner` 在没有
  `_start` 时按 module 契约走 `_initialize()`+`x64_init_module(0)`；module-mode
  guest 的 `env.memory`/`__indirect_function_table` 由 host 创建（默认 64 MiB，
  `options.memoryBytes` 可调）。`/proc/self/exe` 会映射回进程当前镜像路径，
  所以安装后的 busybox 在 applet re-exec 之后仍然是安装镜像。

## 8. 已知缺口（如实）

1. **x64lang 0.4.0-m3 没有 `--program-module`**：程序只能整镜像（`kind:"image"`）。
   `probeTool()` 会探测该开关，有则自动走 `program-module` 分支（代码路径已在
   `translateTask` 里）。替代方案用 `-DX64_ENABLE_FORK=1` 恢复 argv。
2. **安装镜像自带 memory**（导出）而不是导入：与文档「程序模块导入
   memory/table」不同；对 exec 无影响（runtime 会切换 memory 引用）。
3. **被 dlopen 的模块没有装载窗口约定**：`--module` 链接的模块用 guest 虚拟地址
   访问自己的 image/stack 窗口，host 必须按 `x64_win_*` 表把 ELF PT_LOAD 放进
   Memory 并填 `x64_win_ptr`。安装器的模块不导出可用的窗口映射，清单也没有
   image base/size，loader 无法把 caller 传来的路径指针翻译成共享内存偏移。
   要补齐需要：模块导出 `x64_win_*`、清单记录 image base/size（或保留 ELF
   字节）、`__x64_host_load_module` 走同一张窗口表。这是 `--program-module`
   那一块缺失的同一处。
4. **`needs` 目前只由包声明**：从 rootfs 派生的 app（`deriveApp`）`needs` 为空，
   它的依赖由 `DT_NEEDED`/SONAME 图负责（缺库是 `ENEEDED`）。两种机制不会互相
   冒充。
5. **覆盖率**：静态 busybox 的 `seq` 等 applet 仍会撞上未 lift 的指令
   （`reason 3`）。清单只能 `verified:false`/trap 记录，安装器不静默成功。
6. guest 侧安装器（`c6os install`、`c6os_module_install/exec/list`）、页内读
   `c6os-app/1`（`tools/c6os-app.mjs` 除 `node:crypto` 外无宿主依赖，WebCrypto
   可直接替换）属于下一轮。
7. ~~本基线里 `docs/x64-installer.md` 还是旧版~~：本轮基线（08d9bd9）已经落地
   `docs/c6os-wasm-linux-app.md`（§0.2 容器 / §8 签名）、`docs/x64-installer.md`
   与 `SIGNING.md`，它们现在是**规范来源**；本文件与它们的冲突以文档为准。

## 9. 测试

```
node --test tools/x64lang-install.test.mjs                      # 30 tests, 29 pass 1 skip
X64LANG_BIN=/home/winger/x64lang/build/x64lang \
  node --test tools/x64lang-install.test.mjs                    # 30/30 pass（真 musl DSO）
node --test tools/c6app-sign.test.mjs                           # 签名矩阵（含 mkpkg 打包 leg）
node tools/ci/run-node-suites.mjs --only x64lang-install,c6app-sign
```

容器相关的 9 个测试（§5 的规则逐条对应）：首成员/sha256/可复现、格式选择顺序、
版本/未知格式/坏 tar/缺成员/坏 sha256 的拒绝、安装记录 `app.format` 与缓存键、
`-ENOTSUP`、`needs` 按身份（含跨 run）、同版本双 abi 拒绝、`--package` 出包与
无翻译器重装、旧缓存键仍命中的迁移。

测试是自足的：ELF 夹具在测试里逐字节构造，桩翻译器（`--translator`）产出
8 字节合法 wasm，所以不依赖 x64lang/clang；真翻译 leg 用 `X64LANG_BIN` 打开，
翻译的是仓库自带 Alpine 镜像里的真 musl DSO。已注册进
`tools/ci/run-node-suites.mjs`。

签名部分（§11，9 个 leg）：签名包安装 `verified:true` 并记录 provenance；
`install <pkg>` CLI 打印 `verified:true`；manifest 改一字节 → `-EBADMSG` 且
**一个字节都不写**；未知 keyId → `-EKEYREJECTED`；`require` 下缺签名 →
`-ENOSIG`；`allow-unsigned` + `--insecure` 记录 `verified:false, insecure:true`；
`strict` 拒绝一个不可信签名（`require` 接受）；`verify-installed` 检出被改的
落盘模块；端到端 `mkpkg` → `c6app-sign sign` → `install` → 执行 `_start` 得到
`hello from c6app`（测试里手工编码一个真 wasm 程序，不需要工具链）。

## 10. 补丁

`patch-installer-signing.diff`（对基线 `08d9bd9`，10 个文件）：新增
`tools/x64lang-install.mjs`、`tools/x64lang-install.test.mjs`、`tools/c6os-app.mjs`、
`tools/guest-installer/mkpkg.mjs`、本文件；修改
`tools/ci/run-node-suites.mjs`、`web/x64-alpine/web/{adapter,image-firmware,worker,page,image-cache}.mjs|js`。
`git apply --check` 对 `08d9bd9` 干净应用（见 `INSTALLER-SIGN.md` 的 re-anchor 说明：
旧补丁是按 `2ada403` 之前的基线写的，只有 `run-node-suites.mjs` 的上下文需要
重锚，5 个 web 文件按原样应用）。

## 11. 签名：安装前校验、清单 provenance、落盘复验

安装器现在是**验证点**，不是签名器：`c6os-app/1` 容器在解包/翻译前用
`verifyPackage()`（`tools/c6app-manifest.mjs`，与签名 CLI 同一份规范化/摘要实现）
校验「规范化 manifest 签名 + 每个 artifact 的 format/path/sha256/size」，通过后
才创建 `<out>`。没有「校验失败但继续」的分支（`docs/c6os-wasm-linux-app.md` §8.4）。

### 11.1 策略与选项

| 选项 | 含义 |
|---|---|
| `--signature-policy require\|allow-unsigned\|strict` | §8.3 策略；缺省读 `install.conf`，再缺省 `allow-unsigned`（本宿主安装器是开发工具；guest 安装器默认 `require`） |
| `--trust-dir DIR` | 信任锚 `<keyId>.pub`（默认 `/etc/c6os/trust.d`） |
| `--revoked-dir DIR` | 吊销目录（默认 `<trust-dir>/../revoked.d`） |
| `--install-conf FILE` | 读 `signature-policy = …`（默认 `/etc/c6os/install.conf`，`C6OS_INSTALL_CONF` 可覆盖） |
| `--insecure` | 只允许配 `allow-unsigned`；即使签名恰好有效也记 `verified:false, insecure:true` |

策略语义就是 `verifyManifest` 的语义（`SIGNING.md` §5）：`require` 要一个可信、
未吊销、有效的签名；`allow-unsigned` 放行但记 `insecure:true`；`strict` 要求每个
签名都可信有效且至少一个 `publisher`。吊销在任何策略下都是致命的。目录 rootfs
（不是包）不参与签名检查，其 provenance 记为 `verified:false, insecure:true`。

### 11.2 错误码 → 退出码

| 码 | 退出码 | 何时 |
|---|---|---|
| `-ENOSIG` | 10 | `require`/`strict` 下容器没有签名 |
| `-EKEYREJECTED` | 11 | 未知/吊销 keyId、算法不支持、可信锚与文件名不符、`strict` 下存在不可信签名 |
| `-EBADMSG` | 12 | manifest/artifact 字节与签名或声明不符（含 manifest 改一字节） |
| `-ENOTSUP` / `-EPOLICY` | 13 | 未知 artifact format / 未知策略 |
| 用法错误 | 2 | 参数错误（`--insecure` 配 `require`/`strict` 也走这里） |

错误串形如 `-EKEYREJECTED: libfoo@1.0: signature verification failed
keyId=<id> alg=ed25519`，随后原样带出库的每条 reason（每条都带 keyId/alg/path）。
实现细节：库对「可信锚但签名不验」报 `-EKEYREJECTED`；安装器按 §8.4 的
「摘要/字节不符」行把它映射为 `-EBADMSG`——manifest 改一字节正是这种语义，
未知/吊销 key 仍是 `-EKEYREJECTED`。

### 11.3 记录在哪里

`c6os-modules/1` 顶层 `signature`（本次运行的策略与结论）+ 每个 module 条目：

| 字段 | 含义 |
|---|---|
| `digest` | 规范化 manifest 的 sha256（签名覆盖的那个摘要） |
| `signerKeyId` / `signerRole` | 选中 artifact 所属包的签名者；未签名 = `null` |
| `verified` | 可信签名且字节相符；`allow-unsigned`/目录输入恒 `false` |
| `insecure` | 无有效签名（或 `--insecure`）时 `true` |
| `format` | 目标选中的 artifact 格式（`c6wasm`/`x64`…），已在缓存键里 |
| `artifactSha256` | 选中 artifact 字节的 sha256（`c6wasm` 时 = `moduleSha256`） |

`apps[].format` 与 `apps[].signerKeyId` 一起进缓存键：同样的字节由不同签名者
签，是不同信任决定，不是缓存命中。`entries[].smokeVerified` 保留原来的
`--verify` 冒烟结果，与签名 `verified` 分开——冒烟通过永远不会把未签名包写成
`verified:true`。

### 11.4 可选加载时校验

```
node tools/x64lang-install.mjs verify-installed <name> --out <dir> [--json]
```

重新哈希 `<out>/<module>`：必须等于记录的 `moduleSha256`，`c6wasm` 产物还要等于
`artifactSha256`。退出码 0 通过 / 1 被篡改 / 2 无此 app。loader 可以在实例化前
调用它（或做同样的两次 sha256）并带 path+keyId 拒绝；**本版 loader 未强制执行**
（`web/x64-alpine/web/adapter.mjs` 仍按清单装载）。

### 11.5 还没做的

- 签名器：安装器只验签；`--package` 出的包**未签名**，发布前用
  `tools/c6app-sign.mjs sign` 签（`--help` 的 `--package` 条目也写明了这点）。
- TOFU（`/var/lib/c6os/trust.d/seen`）与「至少 N 个可信签名」未接到安装器 CLI。
- guest 侧安装器：`tools/guest-installer/` 的 C 校验已就绪，但 `c6os install`
  还没接。
- 目录 rootfs 里内嵌的包逐个验签；其中一个被拒 → 整次安装中止（不做部分安装）。
