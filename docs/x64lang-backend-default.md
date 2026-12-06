# 把 wasm 直出后端设为默认

目标：`x64lang` 默认不再经过 LLVM IR/clang，而是从 x86-64 直接编码 wasm32；
IR 管线保留为显式选项和回退路径。切换必须对现有 guest 完全透明——同一份
ELF 编出的 wasm 行为不变，`busybox echo hello` 仍然输出 `hello`。

## 0. 现状（切换前）

- `--backend=ir`（默认）：lift → `.ll` → clang/wasm-opt。冷启动 325.9 s，
  129 B/指令，code 41.15 MB / 43.13 MB。
- `--backend=direct`：`src/x64/wasm/{encode,lower,module}.c6` 直接编码。
  D1 只覆盖 hello；D2 加了块/分支/调用/内存/flags/trap（653 ok/1 skip/6 个
  历史 FAIL）；ALU/lazy-flags 在独立补丁里；仍是实验选项。
- 覆盖缺口（D3/D4）：shifts/rotates、`imul`/`mul`/`div`/`idiv` 的
  helper 形态、`adc`/`sbb`/`pushf`、`xchg`、`cmpxchg`/`bt`、SSE 族、
  字符串指令、间接调用的目标发现。

直接硬切默认会让真实程序（busybox 用了 SSE 与字符串指令）在编码阶段失败，
因此采用**自动模式**作为默认，而不是无条件 direct。

## 1. 后端选择语义

| 模式 | 行为 |
|---|---|
| `--backend=auto`（新的默认） | 先按覆盖表扫描程序：**每条**要编码的指令都有 direct 形态才走 direct，否则整程序走 IR，并在 stderr 一行说明回退原因与前 N 条不支持的指令 |
| `--backend=direct` | 强制 direct；遇到未覆盖指令是错误（退出非 0，报告地址+字节），不再静默 |
| `--backend=direct+fallback` | 逐函数：函数内指令全覆盖就直出，否则该函数回退 IR；模块内混排（需要两条路径共用同一 runtime/内存/表布局） |
| `--backend=ir` | 旧行为，永远可用，作为逃生口 |
| 环境变量 `X64LANG_BACKEND` | 覆盖默认值（`auto`/`direct`/`ir`），CI 用它跑双路径对比 |

`auto` 的选择结果必须出现在 `--stats` 里：
`backend=direct|ir(fallback: <n> unsupported: <op>…)`、`direct_functions=`、
`ir_functions=`、`direct_insns=`、`unsupported_insns=`。

## 2. 为什么先 auto 而不是硬默认

- `direct` 的缺口是**正确性**问题，不是性能问题：未覆盖指令没有等价编码，
  只能报错或回退。默认模式下报错等于把 guest 编坏。
- `auto` 让默认立即生效：所有已被 direct 覆盖的程序（D1/D2/ALU 测试集，
  以及任何只含这些指令的 ELF）现在就走直出，享受 0.25 s 级编码；
  busybox 这类含未覆盖指令的程序行为不变，并明确告知还差哪些指令。
- 当 D3/D4 补齐、`unsupported_insns=0` 时，`auto` 与 `direct` 等价，
  再把默认值改成 `direct` 只需一行；此文件同时是验收清单。

## 3. 切换步骤

1. **覆盖扫描**：一个只读 pass 用现有解码器走一遍 `.text`，按覆盖表分类
   `direct/fallback`；结果进 `--stats`。不额外复制解码逻辑，复用
   `direct_host.mjs` 的覆盖表来源（该表由 lower/encode 的 opcode 分派生成，
   避免手写名单漂移）。
2. **默认值切换**：`src/main.c6` 的 backend 默认改 `auto`；`--backend` 与
   `X64LANG_BACKEND` 解析保持向后兼容（旧脚本传 `ir` 不受影响）。
3. **回退实现**：`auto` 下程序不满足覆盖条件时，按 IR 管线原样编译，
   stderr 打印一行 `x64lang: backend=ir (direct misses 12 insns: 0f 6f, …)`；
   不写半成品 wasm。
4. **direct+fallback**（逐函数混排）：同一模块内直出函数与 IR 函数共享
   runtime/内存/表；IR 函数由现有管线编成 object 后参与 link。这一步独立
   提交，不与默认值切换捆绑。
5. **测试**：
   - 双路径对比：`tests/direct_host.mjs` 增加 `--compare`，同一 ELF 分别用
     `direct`/`ir` 编出 wasm，跑同一组 argv，stdout/exit 必须逐字节相同；
   - 覆盖报告测试：给一个含 SSE 的 fixture，断言 `auto` 选 IR 且诊断含
     未覆盖指令；给一个 D2 覆盖范围内的 fixture，断言 `auto` 选 direct；
   - `X64LANG_BACKEND=direct` 时未覆盖指令必须非 0 退出并给出地址+字节；
   - 端到端：`node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc` 在
     `auto` 下仍然 boot 并 `busybox echo hello` → `hello`（回退 IR 也行，
     证据里要写明实际路径与原因）；
   - `./tests/insns.sh`、`./tests/run.sh` 全绿基线不退化。
6. **文档**：README/`docs/semantics.md` 更新默认值、`--backend` 语义、
   `--stats` 字段；本文件从“计划”改为“已生效”，并记录当时的覆盖缺口。

## 4. 风险

- **静默回退掩盖退步**：`auto` 的回退必须永远在 stderr 与 `--stats` 里可见；
  CI 增加一条 `unsupported_insns` 预算，超过就报警而不是静默通过。
- **两条路径行为漂移**：runtime/内存/表布局必须共用实现，任何一侧改动
  都要跑 `--compare` 全量 fixture；差异视为阻断性 bug。
- **性能预期**：直出编码 0.25 s（2.59 M insn/s）对比 IR 冷启动 325.9 s，
  但 wasm-opt 后处理与 link 仍占大头；默认切换的收益要在端到端时间上
  量（预计 8–30×），不能只报编码阶段。
- **回退程序的尺寸**：IR 回退仍产出 41 MB 级 wasm；直出程序预计 7 MB 级
  guest 中位。两者在同一个磁盘/上传流程里共存，固件打包要按实际文件。

## 5. 验收

- `x64lang --backend=auto` 是默认；`--help`/`--stats` 反映新模式。
- 直出覆盖范围内的 fixture：默认走 direct，`--compare` 与 IR 逐字节一致。
- 含未覆盖指令的 fixture 与 busybox：默认回退 IR，诊断含指令列表，
  guest 仍能 boot 并跑 `busybox echo hello`。
- `X64LANG_BACKEND=direct` 强制模式下未覆盖指令失败得清楚（地址+字节）。
- 全套测试 0 new FAIL；`docs` 与 README 同步。

## 6. 最终标准：wasm 后端与原生 docker 输出逐字节一致

这是本工作真正的验收线：同一个程序、同一组 argv/env/stdin，在
**原生 x86-64（docker 容器或宿主直接执行）** 与 **wasm 后端编出的 guest**
里运行，必须产生逐字节相同的 stdout、stderr 和相同的退出码。IR 路径与
direct 路径都不例外——只要最终 guest 跑出来不一样，就是 bug。

### 6.1 对比工具

`tools/x64lang-parity.mjs`（Node，独立于 x64lang 仓库）：

```
node tools/x64lang-parity.mjs run --elf <static-elf> --args ... [--stdin F] [--env K=V]...
node tools/x64lang-parity.mjs run --image busybox:1.36.1-uclibc --cmd "busybox echo hello"
node tools/x64lang-parity.mjs suite --corpus tools/parity/corpus.json [--backend direct|ir|auto]
```

- 原生侧：`--elf` 直接在宿主执行（或用 `docker run --rm` 跑同一镜像命令）；
- wasm 侧：`--elf` 用 x64lang（`--backend` 指定）编成 guest.wasm，走
  `web/x64-alpine/web/adapter.mjs` 启动，喂同样的 argv/env/stdin；
- 比较：stdout 字节、stderr 字节、退出码，另记 `trap`/reason 与耗时；
  不一致时打印首个差异偏移、两侧 hexdump、退出码差异；
- `suite` 模式对语料逐条跑并汇总 `N/N byte-identical`，退出码非 0 表示有差异。

### 6.2 语料

`tools/parity/corpus.json`：每条 `{name, elf|image, argv, env, stdin,
compare:[stdout,stderr,rc]}`。起始集合：

- busybox 静态 stripped：`echo hello`、`echo -e 'a\tb'`、`--list`、
  `--help`、`id`、`whoami`、`cat`、`wc -c`、`sort`、`printf '%s %d'`、
  `sh -c 'echo $((2+3)); for i in 1 2; do echo $i; done'`；
- x64lang 自己的差分 fixture（ALU/flags/x87/SSE/string）各一组；
- 失败/异常路径：不存在的文件、坏参数、非 0 退出。

### 6.3 允许的规范化（必须显式登记）

只有时间、pid、随机数这类**本就不可复现**的字节允许规范化，且每条都要在
corpus 里写 `normalize: [...]` 与理由；其余一律逐字节比较。任何
「跑出来差不多」的判定都算失败。

### 6.4 门禁

- `node --test tools/x64lang-parity.test.mjs` 进 `tools/ci/run-node-suites.mjs`；
- 切换默认后端前，`--backend=auto` 与 `--backend=ir` 两条路径都必须让
  语料 **100% byte-identical**；
- busybox 端到端（`node tools/x64-docker-guest.mjs busybox:1.36.1-uclibc`
  + `busybox echo hello`）纳入同一语料，作为最终证据之一；
- 每发现一类不一致（例如 scanf/浮点格式化/stdio 缓冲/syscall 返回差异），
  先在语料里加最小复现，再修，再跑全量。
