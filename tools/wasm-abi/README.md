# wasm-linux ABI coverage / gaps

把“wasm-linux ABI 现有覆盖 + 通用 Linux 程序缺口”做成可重复生成的清单，
给 `docs/wasm-linux-generic-design.md` 的 L1/L2 施工排序。这里只有分析脚本
和文档，不改内核 ABI 语义，也不加 Makefile target（集成者按需接）。

## 重跑

```sh
node tools/wasm-abi/coverage.mjs
```

产物：`docs/wasm-linux-abi-coverage.md`（脚本覆盖写，**表格不要手改**）。
末行固定为：

```
coverage: implemented=N stub=N missing=M total=T
```

其它用法：

```sh
# CI：只校验文档是否与源码同步，不写文件；过期时 exit 1
node tools/wasm-abi/coverage.mjs --check

# 用别的 musl 头（例如本地 checkout）覆盖 vendored 副本
MUSL_SYSCALL_H=/path/to/musl/arch/wasm32/bits/syscall.h.in \
  node tools/wasm-abi/coverage.mjs
```

输入定位顺序：`MUSL_SYSCALL_H` → `tools/wasm-abi/vendor/musl/...` →
`tools/wasm-linux/musl/...` → `third_party/musl/...` → `build/wasm-abi/`
缓存 → 按 pin 下载（校验 sha256）。下载失败时给出可操作的错误并退出，
不依赖 `/tmp` 作为长期路径。

## 输入与来源

- c6os 实现：`abi/wasm-linux/wasm_syscall.c6`（分支 +
  `WASM_LX_SYS_*`）和 `abi/wasm-linux/wasm_abi.h`（宏 → 内部号）。
  implemented/stub/missing 按**分支名**判定；stub 当前只有
  `rt_sigaction`/`rt_sigprocmask`（固定返回 0）。
- guest 号表：`tombl/musl` 的 wasm32 端口，**pin
  `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f`**，
  文件 `arch/wasm32/bits/syscall.h.in`（asm-generic 号）：
  <https://github.com/tombl/musl>。vendored 副本见
  `vendor/musl/arch/wasm32/bits/syscall.h.in`，
  sha256 `295ad2317cacd61a0594b798049bd6aea533dad932eb54efdeb54342e6485b6b`。
- x86-64 号：Linux 6.x 的
  `arch/x86/entry/syscalls/syscall_64.tbl`。脚本里只嵌入 name/number
  事实（约 360 项），不复制内核代码；x86-64 没有独立号的 `*_time64`
  变体在表里显示 `—`，由 L1 翻译层按同一基础 syscall 处理。

脚本还会做两件事：

1. 把 musl 的 `*64`/`__NR3264_*` 别名折叠到同一行
   （`fstat64`→`fstat`、`_llseek`→`lseek` 等），避免重复计数。
2. 对比 c6os 宏数值与 Linux x86-64 号；不一致时写到生成文档的
   “号表漂移警告”并在 stderr 重复。当前已知 2 条：
   `sendto`（c6os 46 vs 44）、`recvfrom`（47 vs 45）。翻译层不要复用
   c6os 的 `WASM_LX_SYS_*` 数值。

## 文档

- `docs/wasm-linux-abi-coverage.md`：自动生成的完整清单，含
  name / x86_64 nr / asm-generic nr / c6os 状态 / L0-L4 优先级、
  按级别统计和漂移警告。
- `docs/archive/wasm-linux-abi-gaps.md`：手写的施工报告（≤100 行），
  分层缺口、L1 依赖序、号表/结构双栈风险、明确不支持的边界。

## 改变判定或优先级

- 新增/删除 c6os 分支：直接跑脚本，状态自动跟随源码；不需要改表。
- 新增优先级：改 `coverage.mjs` 顶部的 `addPriority('L1', [...])`；
  没列出的名字落到 `L4`（兜底“之后再做/不承诺”）。
- 更新 musl pin：替换 `vendor/musl/arch/wasm32/bits/syscall.h.in`，
  同步脚本里的 `MUSL_PIN`、`MUSL_URL`、`MUSL_SHA256`，重跑并检查漂移警告。
- 新增 x86-64/asm-generic 别名：改 `MUSL_ALIASES` 或
  `X86_64_NAME_ALIASES`，不要手改生成文档。

## 许可

- 脚本和 `docs/` 随本仓库（Apache-2.0）。
- vendored 的 musl 头与 `vendor/musl/COPYRIGHT` 为 MIT
  （Copyright © 2005-2020 Rich Felker, et al.）；只 vendored
  `arch/wasm32/bits/syscall.h.in` 一个文件，未改内容。
- x86-64/asm-generic syscall 号是内核 ABI 事实；名称和编号来源已在上面
  注明。第三方 musl 端口按 MIT/原许可证保留出处。