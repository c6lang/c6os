# 默认后端 = wasm 直出（direct）

决定：`x64lang` 默认不再走 LLVM IR/clang，直接 x86-64 → wasm32 编码。
**没有 auto、没有静默回退**：覆盖不了的指令直接报错退出。IR 管线保留为
显式的 `--backend=ir`（逃生口/对照用），不再是默认。

## 1. 语义

| 模式 | 行为 |
|---|---|
| 默认（`--backend=direct`） | 直出编码。遇到未覆盖指令：退出码非 0，stderr 打印 `<elf>: <addr> [<bytes>] <insn> unsupported by the direct backend`，并按 `--stats` 计数；绝不产出半成品 wasm |
| `--backend=ir` | 旧管线（lift → `.ll` → clang/wasm-opt），永远可用 |
| `X64LANG_BACKEND` | 覆盖默认值，只接受 `direct` / `ir`（`auto` 已删除，传了即用法错误） |
| `--soft-mmu` | **两个后端都接受**（direct 不再 1:1 映射：它把窗口表写进产物，见 `docs/x64lang-docker-guest.md` §3.1） |
| 模块发射（`--module`/`--rtld`/`--table-base`、`--program-module`） | **只有 IR 路径**。直出后端还没有模块行，传了报 `x64lang: --module/--rtld/--table-base describe IR loader metadata (D3)` 并非 0 退出（`docs/x64lang-gap-register.md` B2/B6、A8） |
| `tools/x64lang-install.mjs` | 按任务选后端：DSO/模块 → `--backend=ir`，整程序 → `--backend=direct`；`--backend=direct` 配模块任务是用法错误（exit 2），不静默回退（`docs/x64-installer.md`「后端选择」） |

`--stats` 增加 `backend=direct`、`direct_functions=`、`direct_insns=`、
`unsupported_insns=`（默认模式下恒为 0，否则已经报错退出）。

## 2. 为什么不要 auto

- 用户决定：默认就是直出，覆盖不了就报错。auto 的"静默整程序回退"会让
  直出覆盖率悄悄退步，默认模式名不副实。
- 报错是可执行的信号：地址 + 操作码字节 + 指令名，直接变成下一个覆盖任务，
  而不是一份没人看的诊断行。

## 3. 前置条件：覆盖必须真的够

默认切换本身是几行代码，真正的成本是覆盖表。切换前后必须做到：

1. 405 个 busybox applet 所需的全部指令（含 SSE、字符串指令、`rep` 前缀、
   shifts/rotates、`imul/mul/div/idiv`、`adc/sbb/pushf/popf`、`xchg`、
   `cmpxchg/bt`、间接调用目标发现）都在 direct 覆盖表内；
2. 覆盖表由 lower/encode 的 opcode 分派生成，不手写名单，避免漂移；
3. `--backend=direct` 下 `busybox echo hello` 与全部 405 applet 与原生
   逐字节一致（`docs/parity.md`、`tools/parity/all-applets.mjs`）；
4. 差异用例先进语料再修，任何"差不多"都算失败。

## 4. 测试

- `tests/run.sh`：所有原本依赖默认 IR 的用例显式加 `--backend=ir`（或改成
  直出产物对比），保证套件仍然 `PASS: x64lang M4` 且 0 FAIL；
- 新增：默认模式断言（不传 `--backend` 时 `--stats` 报 `backend=direct`）；
- 新增：未覆盖指令 fixture（例如一段 SSE）默认模式必须非 0 退出，stderr
  含地址与操作码字节，且不写输出文件；
- `X64LANG_BACKEND=auto` 必须是用法错误；
- 直出路径的差分测试：同一 fixture 用 `direct` 与 `ir` 编出 wasm，跑同一组
  argv，stdout/stderr/rc 逐字节一致（`tools/x64lang-parity.mjs`）；
- 端到端：`node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc` 默认走
  direct（`--backend=direct --soft-mmu --lift-all`，一条命令，无 LLVM/wasm-ld），
  `busybox echo hello` → `hello`（`--argv` 在构建期烘进初始栈），405 applet 全绿；
  `tools/x64lang-parity.mjs` 与 `tools/x64-docker-guest.args.test.mjs` 都以
  direct 为默认，且不再接受 `auto`；
- 安装器（`tools/x64lang-install.test.mjs`）：DSO 安装必须显式要
  `--backend=ir`（Alpine musl DSO 那条真机用例）；整镜像回退（工具没有
  `--program-module`）仍是 direct，有 `--program-module` 时程序走 IR 的模块路径；
  `--backend=direct` 配 DSO 必须 exit 2 并点名模块，而不是写出坏产物——这是
  直出成为默认后端时唯一需要把翻译命令改回 IR 的地方。

## 5. 风险与对策

- **默认模式编不出旧镜像**：这是预期行为——报错即任务清单。CI 同时跑
  `--backend=ir` 的旧套件，保证 IR 路径不退化。
- **测试大面积需要显式 `--backend=ir`**：一次性改完并在 README 说明
  "默认直出，对照/旧行为用 `--backend=ir`"。
- **覆盖表与实现漂移**：覆盖表从分派表生成，且新增 opcode 必须同时有
  fixture；CI 检查 `unsupported_insns=0` 的语料集合只增不减。
- **性能预期**：编码 0.25 s（2.59 M insn/s）对比 IR 冷启动 325.9 s，
  但 link/wasm-opt 仍占端到端大头；报告要报端到端时间与尺寸。

## 6. 验收

- `x64lang`（无参数）默认 `backend=direct`；`--backend=ir` 走旧管线；
  `X64LANG_BACKEND=auto` 报用法错误。
- 未覆盖指令：非 0 退出 + `addr`/`bytes`/`insn` 诊断，无输出文件。
- 405/405 applet 与原生逐字节一致（direct 路径），IR 路径同样 405/405。
- 套件 `PASS: x64lang M4`、0 FAIL；`insns.sh` PASS。
- busybox 端到端 `echo hello` 字节一致，作为最终证据。